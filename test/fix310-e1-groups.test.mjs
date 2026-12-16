// fix310-e1-groups.test.mjs — Batch E1 regression tests for release
// 3.0.10 (groups / chats family):
// - HB-914: a w:gp2 <member_add_mode> text that is not one of the
//   two recorded values was fabricated into 'admin' and merged
//   into the cached metadata; the same binary coercion sat in
//   parseGroupNode. Both paths now parse strictly.
// - HB-914 add. 1: a present-but-unrecorded membership approval
//   `state` was fabricated into joinApprovalMode: false. Only
//   'on' / 'off' state a mode now.
// - HB-915: pre-key upload truncated key ids above 2^24 via the
//   u24be mask; the upload now refuses with
//   session/invalid-key-id instead of registering the wrong id.
// - HB-916: receiveKeyOf keyed status@broadcast stanzas on the
//   broadcast address itself ("status") for every poster, so one
//   poster's flood dropped other posters' stanzas. Broadcast now
//   keys on the participant, like groups.
// - HB-918: GroupsService lost its cache-coherence subscriptions
//   permanently after one disposeAll -> startAll cycle. start()
//   now re-installs them (idempotently).
// - HB-921: acceptInviteWithStatus threw on a malformed response
//   with an empty context; it now carries inviteCode + recovery,
//   mirroring the HB-883 fix in acceptInvite.
// - HB-922: updateDescription failed outright when the metadata
//   read failed, though `prev` is optional; the write now runs
//   prev-less after a failed read.
// - HB-795 add. 4: invalidation did not drop metadataInFlight
//   (B1), and a merge on an empty cache did not retire the fetch
//   ticket (B2). Both generation moves now land.
// - HB-795 add. 5: the bulk write guard was blind to never-cached
//   keys (undefined === undefined). Invalidation / merge now move
//   the key's write sequence even when nothing is cached.
// - HB-897 add. 1: parseGroupNode clamped an invalid size
//   ("-5" -> 0, huge -> MAX_SAFE_INTEGER) instead of falling
//   back to the participant count.
// - HB-853 add. 3: onPlaceholderResend and downloadViewOnceFromRaw
//   remembered copies directly, bypassing rememberIfUseful, so a
//   credential-less copy evicted the good copy in the store.
// - HB-660 add. 7: a TOFU pin commit failing after a successful
//   pkmsg decrypt was swallowed silently; it now surfaces once
//   on onStoreFailure as signal/store-failed, plaintext intact.
// - HB-830 add. 1: a non-function `now` slipped past ?? and threw
//   a raw TypeError at vote() time; the constructor now refuses
//   it with a structured error.
// - HB-939: acceptInvite / acceptInviteWithStatus / getInviteInfo
//   passed a raw `code` through as an attribute; a non-string was
//   dropped by the encoder and the invite departed code-less.
//   All three now refuse a non-string/empty code up front.
// Every test fails when its fix is neutralized (toggle-verified).

import assert from 'node:assert/strict'
import { payloadIsLogin, SUCCESS_STANZA } from './helpers/login-payload.mjs'
import { after, test } from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { createClient } from '../dist/esm/client/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { decodeNode, encodeNode } from '../dist/esm/kernel/codec/index.js'
import { KernelError } from '../dist/esm/kernel/errors.js'
import {
	FrameReassembler,
	MemoryCredsStore,
	NoiseResponder,
	STREAM_HEADER,
	xeddsaSign,
	encodeCertificateDetails,
	frameMessage,
	generateX25519KeyPair,
} from '../dist/esm/kernel/session/index.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'
import { buildOutgoing } from '../dist/esm/services/content.js'
import { GroupsService, parseGroupNode } from '../dist/esm/services/groups.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'
import { NewsletterVotePoll } from '../dist/esm/services/newsletter-vote-poll.js'
import { NotificationsService } from '../dist/esm/services/notifications.js'
import { ViewOnceDownloader } from '../dist/esm/services/view-once-download.js'

const hasCode = (code) => (err) => err instanceof KernelError && err.code === code
const enc = new TextEncoder()
const dec = new TextDecoder()
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const flush = async () => {
	await sleep(0)
	await sleep(0)
}
const waitFor = async (predicate, timeoutMs = 4000) => {
	const deadline = Date.now() + timeoutMs
	while (Date.now() < deadline) {
		if (predicate()) {
			return
		}

		await sleep(5)
	}

	assert.fail('waitFor timed out')
}

// ---- shared node + fake port helpers ----------------------------------------

const node = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) {
		built.content = content
	}

	return built
}

const iqResult = (content) => node('iq', { type: 'result' }, content)

class FakePort {
	constructor(responder) {
		this.queries = []
		this.responder = responder ?? null
		this.me = { id: '628111@s.whatsapp.net', name: 'Tester' }
	}

	sendNode() {}

	async query(queriedNode) {
		this.queries.push(queriedNode)
		if (!this.responder) {
			throw new Error('fake port has no responder configured')
		}

		return this.responder(queriedNode)
	}

	onNode() {
		return () => {}
	}

	state() {
		return 'registered'
	}

	creds() {
		return { me: this.me, registrationId: 42 }
	}

	get signal() {
		return undefined
	}

	get identity() {
		return undefined
	}
}

const GID = '12345@g.us'
const JID_A = '628111@s.whatsapp.net'
const JID_B = '628222@s.whatsapp.net'

const groupNode = ({ subject = 'Old Subject', size, memberAddText, joinApproval = false, participants = [JID_A, JID_B] } = {}) => {
	const attrs = { id: GID, subject }
	if (size !== undefined) {
		attrs.size = size
	}

	const children = participants.map((jid) => node('participant', { jid }))
	if (memberAddText !== undefined) {
		children.push(node('member_add_mode', {}, memberAddText))
	}

	if (joinApproval) {
		children.push(node('membership_approval_mode', {}))
	}

	return node('group', attrs, children)
}

const groupsWithResponder = (responder, bus) => {
	const port = new FakePort(responder)
	const groups = new GroupsService(port, bus)
	return { port, groups }
}

// ---- HB-897 add. 1: parseGroupNode size strictness ---------------------------

test('HB-897 add. 1: a negative size falls back to the participant count instead of clamping to 0', () => {
	const meta = parseGroupNode(groupNode({ size: '-5' }))
	assert.equal(meta.size, 2)
})

test('HB-897 add. 1: a huge size falls back to the participant count instead of clamping to MAX_SAFE_INTEGER', () => {
	const meta = parseGroupNode(groupNode({ size: '99999999999999999999' }))
	assert.equal(meta.size, 2)
})

test('HB-897 add. 1 controls: garbage, absent, valid and zero sizes keep their recorded readings', () => {
	assert.equal(parseGroupNode(groupNode({ size: 'abc' })).size, 2)
	assert.equal(parseGroupNode(groupNode({})).size, 2)
	assert.equal(parseGroupNode(groupNode({ size: '50' })).size, 50)
	// HB-897 addendum 4 (batch 3.0.22): a stated size below
	// the listed roster — zero included — floors to the
	// roster count instead of surfacing an impossible fact.
	assert.equal(parseGroupNode(groupNode({ size: '0' })).size, 2)
})

// ---- HB-914: strict member_add_mode parsing ----------------------------------

test('HB-914: parseGroupNode omits memberAddMode for a present-but-unrecorded text', () => {
	const meta = parseGroupNode(groupNode({ memberAddText: 'banana' }))
	assert.equal(meta.memberAddMode, undefined)
})

test('HB-914 controls: parseGroupNode maps the recorded texts and keeps the absent default', () => {
	assert.equal(parseGroupNode(groupNode({ memberAddText: 'all_member_add' })).memberAddMode, 'all_member')
	assert.equal(parseGroupNode(groupNode({ memberAddText: 'admin_add' })).memberAddMode, 'admin')
	assert.equal(parseGroupNode(groupNode({})).memberAddMode, 'admin')
})

// ---- notifications harness (HB-914 / HB-914 add. 1 through the cache) --------

class NotifFakePort {
	constructor() {
		this.sent = []
		this.handlers = new Map()
	}

	sendNode(sentNode) {
		this.sent.push(sentNode)
	}

	async query() {
		throw new Error('notifications never query')
	}

	onNode(tag, handler) {
		if (!this.handlers.has(tag)) {
			this.handlers.set(tag, new Set())
		}

		this.handlers.get(tag).add(handler)
		return () => this.handlers.get(tag).delete(handler)
	}

	emitNode(tag, incoming) {
		for (const handler of [...(this.handlers.get(tag) ?? [])]) {
			handler(incoming)
		}
	}

	state() {
		return 'registered'
	}

	creds() {
		return { me: { id: '628111@s.whatsapp.net', name: 'Tester' }, registrationId: 42 }
	}

	get signal() {
		return undefined
	}

	get identity() {
		return undefined
	}
}

const makeNotifRig = (responder) => {
	const bus = new TypedBus()
	const updates = []
	bus.on('groups.update', (payload) => updates.push(payload))
	const { port, groups } = groupsWithResponder(responder, bus)
	const notifPort = new NotifFakePort()
	const notifications = new NotificationsService(notifPort, bus)
	notifications.start()
	return { bus, updates, port, groups, notifPort, notifications }
}

const gp2 = (id, children) => node('notification', { from: GID, id, t: '1793000000', type: 'w:gp2' }, children)

test('HB-914: an unrecorded member_add_mode notification does not flip the cached mode', async () => {
	const rig = makeNotifRig(() => iqResult([groupNode({ memberAddText: 'all_member_add' })]))
	const seeded = await rig.groups.getGroupMetadata(GID)
	assert.equal(seeded.memberAddMode, 'all_member')
	assert.equal(rig.port.queries.length, 1)

	rig.notifPort.emitNode('notification', gp2('N914-a', [node('member_add_mode', {}, 'banana')]))
	await flush()
	const after1 = await rig.groups.getGroupMetadata(GID)
	assert.equal(after1.memberAddMode, 'all_member', 'garbage text must not merge a fabricated admin mode')
	assert.equal(rig.port.queries.length, 1)

	// Controls: the recorded texts still merge.
	rig.notifPort.emitNode('notification', gp2('N914-b', [node('member_add_mode', {}, 'admin_add')]))
	await flush()
	assert.equal((await rig.groups.getGroupMetadata(GID)).memberAddMode, 'admin')
	rig.notifPort.emitNode('notification', gp2('N914-c', [node('member_add_mode', {}, 'all_member_add')]))
	await flush()
	assert.equal((await rig.groups.getGroupMetadata(GID)).memberAddMode, 'all_member')
	rig.groups.dispose()
	rig.notifications.dispose()
})

test('HB-914 add. 1: an unrecorded membership approval state does not flip the cached joinApprovalMode', async () => {
	const rig = makeNotifRig(() => iqResult([groupNode({ joinApproval: true })]))
	const seeded = await rig.groups.getGroupMetadata(GID)
	assert.equal(seeded.joinApprovalMode, true)

	rig.notifPort.emitNode(
		'notification',
		gp2('N914-d', [node('membership_approval_mode', {}, [node('group_join', { state: 'bogus' })])])
	)
	await flush()
	assert.equal((await rig.groups.getGroupMetadata(GID)).joinApprovalMode, true, 'a bogus state must not fabricate false')
	assert.equal(rig.updates.filter((u) => u.groups.some((g) => 'joinApprovalMode' in g)).length, 0)

	// Controls: the recorded states still merge.
	rig.notifPort.emitNode(
		'notification',
		gp2('N914-e', [node('membership_approval_mode', {}, [node('group_join', { state: 'off' })])])
	)
	await flush()
	assert.equal((await rig.groups.getGroupMetadata(GID)).joinApprovalMode, false)
	rig.notifPort.emitNode(
		'notification',
		gp2('N914-f', [node('membership_approval_mode', {}, [node('group_join', { state: 'on' })])])
	)
	await flush()
	assert.equal((await rig.groups.getGroupMetadata(GID)).joinApprovalMode, true)

	// Control (HB-584 facet): an absent state emits nothing.
	const before = rig.updates.length
	rig.notifPort.emitNode('notification', gp2('N914-g', [node('membership_approval_mode', {}, [node('group_join', {})])]))
	await flush()
	assert.equal(rig.updates.length, before)
	rig.groups.dispose()
	rig.notifications.dispose()
})

// ---- HB-918: subscriptions survive dispose -> start ---------------------------

test('HB-918: cache coherence (merge + roster invalidation) works again after dispose -> start', async () => {
	const bus = new TypedBus()
	const { port, groups } = groupsWithResponder(() => iqResult([groupNode({})]), bus)
	assert.equal((await groups.getGroupMetadata(GID)).subject, 'Old Subject')
	assert.equal(port.queries.length, 1)

	groups.dispose()
	groups.start()
	groups.start()

	// The cache was dropped by dispose, so the first read refetches.
	assert.equal((await groups.getGroupMetadata(GID)).subject, 'Old Subject')
	assert.equal(port.queries.length, 2)

	bus.emit('groups.update', { groups: [{ id: GID, subject: 'Merged Subject' }] })
	assert.equal((await groups.getGroupMetadata(GID)).subject, 'Merged Subject', 'the merge listener must be live again')
	assert.equal(port.queries.length, 2)

	bus.emit('group-participants.update', { id: GID, participants: [JID_A], action: 'add' })
	assert.equal((await groups.getGroupMetadata(GID)).subject, 'Old Subject', 'the invalidation listener must be live again')
	assert.equal(port.queries.length, 3)
	groups.dispose()
})

// ---- HB-921 + HB-939: invite methods ------------------------------------------

test('HB-921: a malformed acceptInviteWithStatus response carries inviteCode and recovery', async () => {
	const { groups } = groupsWithResponder(() => iqResult([]))
	await assert.rejects(
		() => groups.acceptInviteWithStatus('CODE921'),
		(err) =>
			err instanceof KernelError &&
			err.code === 'groups/invalid-response' &&
			err.context?.inviteCode === 'CODE921' &&
			err.context?.recovery === 'fetchAllParticipating'
	)
	groups.dispose()
})

test('HB-921 controls: joined and pending responses still resolve with their status', async () => {
	const joined = groupsWithResponder(() => iqResult([node('group', { jid: GID })]))
	assert.deepEqual(await joined.groups.acceptInviteWithStatus('CODE-A'), { status: 'joined', jid: GID })
	joined.groups.dispose()

	const pending = groupsWithResponder(() => iqResult([node('membership_approval_request', { jid: GID })]))
	assert.deepEqual(await pending.groups.acceptInviteWithStatus('CODE-B'), { status: 'pending', jid: GID })
	pending.groups.dispose()
})

test('HB-939: a non-string or empty invite code is refused before any query departs', async () => {
	const { port, groups } = groupsWithResponder(() => iqResult([node('group', { jid: GID })]))
	await assert.rejects(() => groups.acceptInvite(42), hasCode('service/invalid-request'))
	await assert.rejects(() => groups.acceptInvite(''), hasCode('service/invalid-request'))
	await assert.rejects(() => groups.acceptInviteWithStatus(42), hasCode('service/invalid-request'))
	await assert.rejects(() => groups.getInviteInfo(null), hasCode('service/invalid-request'))
	assert.equal(port.queries.length, 0, 'no invite query may depart without a valid code')
	groups.dispose()
})

test('HB-939 control (D0): a valid code departs on the wire and resolves', async () => {
	const { port, groups } = groupsWithResponder(() => iqResult([node('group', { jid: GID })]))
	assert.equal(await groups.acceptInvite('ABC123'), GID)
	const inviteNode = port.queries[0].content[0]
	assert.equal(inviteNode.attrs.code, 'ABC123')
	groups.dispose()
})

// ---- HB-922: updateDescription survives a failed metadata read -----------------

test('HB-922: updateDescription still writes when the metadata read fails', async () => {
	let descriptionSets = 0
	const { groups } = groupsWithResponder((queried) => {
		const child = queried.content?.[0]
		if (child?.tag === 'description') {
			descriptionSets += 1
			return iqResult([])
		}

		throw new Error('read boom')
	})
	await groups.updateDescription(GID, 'brand new description')
	assert.equal(descriptionSets, 1, 'the write must be attempted even though the read failed')
	groups.dispose()
})

test('HB-922 control: a healthy read still supplies prev to the write', async () => {
	let seenPrev
	const { groups } = groupsWithResponder((queried) => {
		const child = queried.content?.[0]
		if (child?.tag === 'description') {
			seenPrev = child.attrs.prev
			return iqResult([])
		}

		const group = groupNode({})
		group.content.push(node('description', { id: 'desc-1' }, [node('body', {}, 'old text')]))
		return iqResult([group])
	})
	await groups.updateDescription(GID, 'newer text')
	assert.equal(seenPrev, 'desc-1')
	groups.dispose()
})

// ---- HB-795 add. 4 / add. 5: generation guards ---------------------------------

const deferred = () => {
	let resolve
	const promise = new Promise((res) => {
		resolve = res
	})
	return { promise, resolve }
}

// Responder whose replies are released manually, in query order.
const manualResponder = () => {
	const pending = []
	const responder = (queried) => {
		const slot = deferred()
		pending.push({ queried, ...slot })
		return slot.promise
	}

	return { pending, responder }
}

const childTagOf = (queried) => queried.content?.[0]?.tag

test('HB-795 add. 4 (B1): a caller arriving after invalidation does not attach to the pre-invalidation fetch', async () => {
	const { pending, responder } = manualResponder()
	const { groups } = groupsWithResponder(responder)
	const first = groups.getGroupMetadata(GID)
	assert.equal(pending.length, 1)

	groups.invalidateGroupMetadata(GID)
	const second = groups.getGroupMetadata(GID)
	assert.equal(pending.length, 2, 'the post-invalidation caller must start a fresh query, not attach to the stale fetch')

	pending[0].resolve(iqResult([groupNode({ subject: 'Stale Subject' })]))
	pending[1].resolve(iqResult([groupNode({ subject: 'Fresh Subject' })]))
	assert.equal((await first).subject, 'Stale Subject', 'the original caller keeps its own result')
	assert.equal((await second).subject, 'Fresh Subject')
	groups.dispose()
})

test('HB-795 add. 4 (B2): a merge on an empty cache retires the in-flight fetch ticket', async () => {
	const { pending, responder } = manualResponder()
	const bus = new TypedBus()
	const { groups } = groupsWithResponder(responder, bus)
	const first = groups.getGroupMetadata(GID)
	assert.equal(pending.length, 1)

	bus.emit('groups.update', { groups: [{ id: GID, subject: 'Merged Subject' }] })
	pending[0].resolve(iqResult([groupNode({ subject: 'Pre-Merge Subject' })]))
	assert.equal((await first).subject, 'Pre-Merge Subject', 'the fetching caller keeps its own result')

	const reread = groups.getGroupMetadata(GID)
	assert.equal(pending.length, 2, 'the pre-merge fetch must not have written the cache — a fresh query is required')
	pending[1].resolve(iqResult([groupNode({ subject: 'Fresh Subject' })]))
	assert.equal((await reread).subject, 'Fresh Subject')
	groups.dispose()
})

test('HB-795 add. 5 (P1): a bulk result sent before an invalidation cannot cache over it for a never-cached key', async () => {
	const { pending, responder } = manualResponder()
	const { groups } = groupsWithResponder(responder)
	const bulk = groups.fetchAllParticipating()
	assert.equal(pending.length, 1)
	assert.equal(childTagOf(pending[0].queried), 'participating')

	// updateSubject departs, is acknowledged, and invalidates the key.
	const write = groups.updateSubject(GID, 'New Subject')
	assert.equal(pending.length, 2)
	assert.equal(childTagOf(pending[1].queried), 'subject')
	pending[1].resolve(iqResult([]))
	await write

	pending[0].resolve(iqResult([node('groups', {}, [groupNode({ subject: 'Old Subject' })])]))
	const data = await bulk
	// HB-795 addendum 33: the stale bulk record leaves the
	// return value too — with nothing fresher cached, the
	// key is absent instead of regressing the caller.
	assert.equal(data[GID], undefined, 'the stale bulk record is not handed back to the caller')

	const reread = groups.getGroupMetadata(GID)
	assert.equal(pending.length, 3, 'the stale bulk record must not be served from cache — a refetch is required')
	pending[2].resolve(iqResult([groupNode({ subject: 'New Subject' })]))
	assert.equal((await reread).subject, 'New Subject')
	groups.dispose()
})

test('HB-795 add. 5 (P2): a merge on a never-cached key leaves a trace the bulk guard can see', async () => {
	const { pending, responder } = manualResponder()
	const bus = new TypedBus()
	const { groups } = groupsWithResponder(responder, bus)
	const bulk = groups.fetchAllParticipating()
	assert.equal(pending.length, 1)

	bus.emit('groups.update', { groups: [{ id: GID, subject: 'Merged Subject' }] })
	pending[0].resolve(iqResult([node('groups', {}, [groupNode({ subject: 'Old Subject' })])]))
	await bulk

	const reread = groups.getGroupMetadata(GID)
	assert.equal(pending.length, 2, 'the bulk record predates the merge and must not be cached')
	pending[1].resolve(iqResult([groupNode({ subject: 'Merged Subject' })]))
	assert.equal((await reread).subject, 'Merged Subject')
	groups.dispose()
})

test('HB-795 add. 5 controls: the guard still works for a cached key, and an undisturbed bulk still caches', async () => {
	// C1: cached key — bulk sent, write lands, bulk is skipped (the
	// pre-existing add. 2 behaviour, unchanged).
	const rigA = manualResponder()
	const a = groupsWithResponder(rigA.responder)
	const seed = a.groups.getGroupMetadata(GID)
	rigA.pending[0].resolve(iqResult([groupNode({ subject: 'Seed Subject' })]))
	await seed
	const bulkA = a.groups.fetchAllParticipating()
	const writeA = a.groups.updateSubject(GID, 'New Subject')
	rigA.pending[2].resolve(iqResult([]))
	await writeA
	rigA.pending[1].resolve(iqResult([node('groups', {}, [groupNode({ subject: 'Old Subject' })])]))
	await bulkA
	const rereadA = a.groups.getGroupMetadata(GID)
	assert.equal(rigA.pending.length, 4, 'a skipped bulk record means the next read refetches')
	rigA.pending[3].resolve(iqResult([groupNode({ subject: 'New Subject' })]))
	assert.equal((await rereadA).subject, 'New Subject')
	a.groups.dispose()

	// C2: no intervening event — the bulk result caches normally.
	const rigB = manualResponder()
	const b = groupsWithResponder(rigB.responder)
	const bulkB = b.groups.fetchAllParticipating()
	rigB.pending[0].resolve(iqResult([node('groups', {}, [groupNode({ subject: 'Bulk Subject' })])]))
	await bulkB
	assert.equal((await b.groups.getGroupMetadata(GID)).subject, 'Bulk Subject')
	assert.equal(rigB.pending.length, 1, 'a cached bulk record is served without a new query')
	b.groups.dispose()
})

// ---- HB-853 add. 3: the resend / raw paths respect the usefulness guard --------

const VO_CHAT = '628111@s.whatsapp.net'

const viewOnceImage = (overrides = {}, envelope = {}) => ({
	id: 'VO1',
	chatId: VO_CHAT,
	from: '628222@s.whatsapp.net',
	fromMe: false,
	timestamp: 1_700_000_000_000,
	viewOnce: 'v2',
	...envelope,
	content: {
		image: {
			url: 'https://mmg.whatsapp.net/vo1',
			mimetype: 'image/jpeg',
			fileSha256: new Uint8Array(32),
			mediaKey: new Uint8Array(32).fill(7),
			caption: 'sekali lihat',
			...overrides
		}
	}
})

test('HB-853 add. 3 (T1): a resend copy with a 16-byte key does not evict the good copy', async () => {
	const requests = []
	const downloader = new ViewOnceDownloader(async (request) => {
		requests.push(request)
		return new Uint8Array([1])
	})
	downloader.onPlaceholderResend(viewOnceImage())
	downloader.onPlaceholderResend(viewOnceImage({ mediaKey: new Uint8Array(16).fill(3) }))
	const result = await downloader.downloadViewOnce(viewOnceImage({ mediaKey: undefined }))
	assert.deepEqual([...result.data], [1])
	assert.equal(requests[0].mediaKey.length, 32, 'the remembered 32-byte key drives the download')
})

test('HB-853 add. 3 (T2): a resend copy without a locator does not evict the good copy', async () => {
	const requests = []
	const downloader = new ViewOnceDownloader(async (request) => {
		requests.push(request)
		return new Uint8Array([2])
	})
	downloader.onPlaceholderResend(viewOnceImage())
	downloader.onPlaceholderResend(viewOnceImage({ url: undefined }))
	const result = await downloader.downloadViewOnce(viewOnceImage({ mediaKey: undefined }))
	assert.deepEqual([...result.data], [2])
	assert.equal(requests[0].mediaKey.length, 32)
})

// Hand-assembled variant of the builder's view-once image proto
// with a shortened mediaKey (the builder itself refuses a short
// key, content/invalid-bytes — the ledger probe's T7 assembled
// its bytes by hand the same way). The mediaKey field (tag 0x42,
// length 0x20, 32 bytes of 0x09) is truncated and the three
// enclosing length prefixes are shrunk by the same amount.
const rawWithShortKey = (keyLength) => {
	const good = buildMessageProto(
		{
			image: {
				url: 'https://mmg.whatsapp.net/raw1',
				mimetype: 'image/jpeg',
				fileSha256: new Uint8Array(32).fill(3),
				mediaKey: new Uint8Array(32).fill(9)
			}
		},
		{ viewOnce: 'v2' }
	)
	let keyField = -1
	for (let i = 0; i + 34 <= good.length; i++) {
		if (good[i] === 0x42 && good[i + 1] === 0x20 && good[i + 2] === 0x09) {
			keyField = i
			break
		}
	}

	assert.ok(keyField > 0, 'the builder output carries the expected mediaKey field')
	// Length prefixes: outer at 2, message at 4, image at 6.
	assert.deepEqual([good[2], good[4], good[6]], [good.length - 3, good.length - 5, good.length - 7])
	const shrink = 32 - keyLength
	const out = new Uint8Array(good.length - shrink)
	out.set(good.subarray(0, keyField + 2), 0)
	out[keyField + 1] = keyLength
	out.fill(0x09, keyField + 2, keyField + 2 + keyLength)
	out.set(good.subarray(keyField + 34), keyField + 2 + keyLength)
	out[2] -= shrink
	out[4] -= shrink
	out[6] -= shrink
	return out
}

test('HB-853 add. 3 (T7): downloadViewOnceFromRaw does not evict the good copy with a 16-byte-key raw copy', async () => {
	const requests = []
	const downloader = new ViewOnceDownloader(async (request) => {
		requests.push(request)
		return new Uint8Array([8])
	})
	downloader.onPlaceholderResend(viewOnceImage({}, { id: 'RAW1' }))
	const base = { id: 'RAW1', chatId: VO_CHAT, from: '628222@s.whatsapp.net', fromMe: false, timestamp: 1_700_000_000_000 }
	const result = await downloader.downloadViewOnceFromRaw(rawWithShortKey(16), base)
	assert.deepEqual([...result.data], [8])
	assert.equal(requests[0].mediaKey.length, 32, 'the good remembered key, not the raw 16-byte key, drives the download')
	assert.equal(requests[0].mediaKey[0], 7, 'the remembered key (fill 7) wins over the raw key (fill 9)')
})

test('HB-853 add. 3 control (T7c): a good raw copy downloads as before', async () => {
	const downloader = new ViewOnceDownloader(async () => new Uint8Array([8]))
	const goodRaw = buildMessageProto(
		{
			image: {
				url: 'https://mmg.whatsapp.net/raw1',
				mimetype: 'image/jpeg',
				fileSha256: new Uint8Array(32).fill(3),
				mediaKey: new Uint8Array(32).fill(9)
			}
		},
		{ viewOnce: 'v2' }
	)
	const base = { id: 'RAW9', chatId: VO_CHAT, from: '628222@s.whatsapp.net', fromMe: false, timestamp: 1_700_000_000_000 }
	const result = await downloader.downloadViewOnceFromRaw(goodRaw, base)
	assert.deepEqual([...result.data], [8])
})

// ---- HB-830 add. 1: a non-function `now` is refused at construction ------------

test('HB-830 add. 1: a non-function now is refused with a structured error, not a raw TypeError at vote time', () => {
	for (const bad of [42, 'x', {}]) {
		assert.throws(() => new NewsletterVotePoll(undefined, { now: bad }), hasCode('runtime/newsletter-vote-invalid-options'))
	}
})

test('HB-830 add. 1 controls: absent, null and function now values construct and vote', async () => {
	const port = async () => {}
	assert.ok(new NewsletterVotePoll(port))
	assert.ok(new NewsletterVotePoll(port, null))
	assert.ok(new NewsletterVotePoll(port, { now: null }))
	const voter = new NewsletterVotePoll(port, { now: () => 424242 })
	const receipt = await voter.vote('123@newsletter', { id: 'm1', options: ['a'] })
	assert.equal(receipt.sentAt, 424242)
})

// ---- HB-916: broadcast receive queue keys on the poster ------------------------

const A_JID = '628111@s.whatsapp.net'
const B_JID = '628222@s.whatsapp.net'
const BROADCAST = 'status@broadcast'

class MsgFakePort {
	constructor(signal, meJid) {
		this.signal = signal
		this.identity = new IdentityMap()
		this.sent = []
		this.handlers = new Map()
		this.meJid = meJid
	}

	sendNode(sentNode) {
		this.sent.push(sentNode)
	}

	async sendNodeTracked(sentNode) {
		this.sent.push(sentNode)
	}

	async query() {
		throw new Error('query is not used by these tests')
	}

	onNode(tag, handler) {
		let set = this.handlers.get(tag)
		if (!set) {
			set = new Set()
			this.handlers.set(tag, set)
		}

		set.add(handler)
		return () => set.delete(handler)
	}

	state() {
		return 'registered'
	}

	creds() {
		return this.meJid ? { me: { id: this.meJid } } : undefined
	}

	inject(incoming) {
		for (const handler of [...(this.handlers.get(incoming.tag) ?? [])]) {
			handler(incoming)
		}
	}
}

class StubSignal {
	constructor() {
		this.plaintext = buildOutgoing({ text: 'halo masuk' }).protoBytes
		this.decryptGate = undefined
	}

	async createGroupSession() {
		return { distributionMessage: new Uint8Array([1, 0xaa, 0x55]), keyId: 1 }
	}

	async encryptForGroup(_groupId, plaintext) {
		return plaintext
	}

	async decryptFromGroup() {
		return this.plaintext
	}

	async processGroupDistribution() {}

	async encryptForPeer(_peerId, protoBytes) {
		return { kind: 'msg', body: protoBytes }
	}

	async processPeerBundle() {}

	async ownPreKeyBundle() {
		const pub = (fill) => {
			const out = new Uint8Array(33)
			out[0] = 5
			out.fill(fill, 1)
			return out
		}

		return {
			signedPreKey: { keyId: 1, keyPair: { publicKey: pub(7), privateKey: new Uint8Array(32).fill(8) }, signature: new Uint8Array(64).fill(9) },
			preKeys: [{ keyId: 2, keyPair: { publicKey: pub(10), privateKey: new Uint8Array(32).fill(11) } }]
		}
	}

	async identityKeyPair() {
		const out = new Uint8Array(33)
		out[0] = 5
		out.fill(12, 1)
		return { publicKey: out, privateKey: new Uint8Array(32).fill(13) }
	}

	async registrationId() {
		return 4242
	}

	async resetPeer() {}

	async decryptFromPeer() {
		if (this.decryptGate !== undefined) {
			await this.decryptGate
		}

		return this.plaintext
	}
}

const broadcastNode = (poster, id) => ({
	tag: 'message',
	attrs: { from: BROADCAST, participant: poster, id, type: 'text' },
	content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: new Uint8Array([1, 2, 3]) }]
})

test('HB-916: one poster flooding status@broadcast does not drop another poster\u2019s stanza', async () => {
	const signal = new StubSignal()
	const port = new MsgFakePort(signal, A_JID)
	const bus = new TypedBus()
	const upsertIds = []
	const overflows = []
	bus.on('messages.upsert', ({ message }) => upsertIds.push(message.id))
	bus.on('messages.receive-queue-overflow', (event) => overflows.push(event))
	const service = new MessagesService(port, bus, { store: new MemoryMessageStore(), sleep: async () => {} })
	service.start()

	let releaseGate
	signal.decryptGate = new Promise((resolve) => {
		releaseGate = resolve
	})
	for (let i = 0; i < 500; i++) {
		port.inject(broadcastNode(A_JID, `a-${i}`))
	}

	port.inject(broadcastNode(B_JID, 'b-0'))
	assert.deepEqual(overflows, [], 'poster B must not be dropped by poster A\u2019s flood')

	releaseGate()
	await waitFor(() => upsertIds.includes('b-0'))
	await waitFor(() => upsertIds.filter((id) => id.startsWith('a-')).length === 500)
	service.dispose()
})

test('HB-916 control: a lone broadcast stanza from a poster is received normally', async () => {
	const signal = new StubSignal()
	const port = new MsgFakePort(signal, A_JID)
	const bus = new TypedBus()
	const upsertIds = []
	bus.on('messages.upsert', ({ message }) => upsertIds.push(message.id))
	const service = new MessagesService(port, bus, { store: new MemoryMessageStore(), sleep: async () => {} })
	service.start()
	port.inject(broadcastNode(B_JID, 'b-solo'))
	await waitFor(() => upsertIds.includes('b-solo'))
	service.dispose()
})

// ---- HB-660 add. 7: a failed pin commit surfaces on the host seam ---------------

const A_PEER = '628111'
const B_PEER = '628222'

const signedIdByProvider = new WeakMap()
const bundleFor = async (provider, preKeyStart = 500) => {
	const identity = await provider.identityKeyPair()
	const registrationId = await provider.registrationId()
	const signedId = (signedIdByProvider.get(provider) ?? 0) + 1
	signedIdByProvider.set(provider, signedId)
	const signed = await provider.generateSignedPreKey(signedId)
	const preKeys = await provider.generatePreKeys(preKeyStart, 1)
	const first = preKeys[0]
	assert.ok(first)
	return {
		registrationId,
		identityKey: identity.publicKey,
		signedPreKey: { keyId: signed.keyId, publicKey: signed.keyPair.publicKey, signature: signed.signature },
		oneTimePreKey: { keyId: first.keyId, publicKey: first.keyPair.publicKey }
	}
}

class PinFailingStore extends InMemorySignalStore {
	constructor() {
		super()
		this.savePinCalls = 0
	}

	async savePeerIdentity(...args) {
		this.savePinCalls += 1
		throw new Error('pin store is down')
	}
}

test('HB-660 add. 7: a pin commit failing after a successful pkmsg decrypt surfaces once on onStoreFailure', async () => {
	const bStore = new PinFailingStore()
	const failures = []
	const b = new EngineSignalProvider(bStore, { onStoreFailure: (err) => failures.push(err) })
	const a = new EngineSignalProvider(new InMemorySignalStore())
	await a.processPeerBundle(B_PEER, await bundleFor(b))
	const pk = await a.encryptForPeer(B_PEER, enc.encode('hello-bob'))
	assert.equal(pk.kind, 'pkmsg')

	const callsBefore = bStore.savePinCalls
	const plaintext = await b.decryptFromPeer(A_PEER, pk.kind, pk.body)
	assert.equal(dec.decode(plaintext), 'hello-bob', 'the plaintext is still returned')
	assert.equal(bStore.savePinCalls - callsBefore, 2, 'the commit was tried and retried once')
	assert.equal(failures.length, 1, 'the failure surfaces exactly once on the host seam')
	assert.equal(failures[0].code, 'signal/store-failed')
})

test('HB-660 add. 7 control: a healthy store commits the pin with no seam call', async () => {
	const bStore = new InMemorySignalStore()
	const failures = []
	const b = new EngineSignalProvider(bStore, { onStoreFailure: (err) => failures.push(err) })
	const a = new EngineSignalProvider(new InMemorySignalStore())
	await a.processPeerBundle(B_PEER, await bundleFor(b))
	const pk = await a.encryptForPeer(B_PEER, enc.encode('hello-bob'))
	const plaintext = await b.decryptFromPeer(A_PEER, pk.kind, pk.body)
	assert.equal(dec.decode(plaintext), 'hello-bob')
	assert.equal(failures.length, 0)
	const pinIds = await bStore.peerIdentityIds()
	assert.deepEqual(pinIds, ['628111.1'], 'the pin is durable in the store under the canonical address')
	assert.ok(await bStore.loadPeerIdentity('628111.1'))
})

// ---- HB-915: pre-key upload refuses key ids above 2^24 --------------------------
// Client rig copied in the fix310-c shape (fake Noise transport).

const FAR_FUTURE = 4_102_444_800

const buildChain = (rootPair, serverIdentity) => {
	const intermediatePair = generateX25519KeyPair()
	const intermediateDetails = encodeCertificateDetails({
		serial: 1,
		notAfter: FAR_FUTURE,
		key: intermediatePair.publicKey,
		issuerSerial: 0
	})
	const intermediate = { details: intermediateDetails, signature: xeddsaSign(rootPair, intermediateDetails) }
	const leafDetails = encodeCertificateDetails({
		serial: 2,
		notAfter: FAR_FUTURE,
		key: serverIdentity.publicKey
	})
	const leaf = { details: leafDetails, signature: xeddsaSign(intermediatePair, leafDetails) }
	return { leaf, intermediate }
}

const registeredRaw = () => {
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	return {
		identityKey: { public: identity.publicKey, private: identity.privateKey },
		noiseKey: { public: noise.publicKey, private: noise.privateKey },
		registrationId: 4242,
		me: { id: '6212345@s.whatsapp.net', name: 'Rig User' }
	}
}

class FakeTransport {
	constructor(rig) {
		this.rig = rig
		this._state = 'idle'
		this.dataHandlers = new Set()
		this.closeHandlers = new Set()
		this.errorHandlers = new Set()
		this.responder = new NoiseResponder({
			identity: rig.serverIdentity,
			prologue: STREAM_HEADER,
			certChain: rig.certChain
		})
		this.reassembler = new FrameReassembler()
		this.cipher = undefined
		this.introChecked = false
		this.helloDone = false
	}

	get state() {
		return this._state
	}

	connect() {
		this._state = 'open'
		this.rig.connectCount += 1
		return Promise.resolve()
	}

	send(data) {
		if (this._state !== 'open') {
			throw new Error(`fake transport cannot send while ${this._state}`)
		}

		this.process(data)
	}

	process(data) {
		let chunk = data
		if (!this.introChecked) {
			this.introChecked = true
			chunk = chunk.subarray(STREAM_HEADER.length)
		}

		for (const frame of this.reassembler.push(chunk)) {
			if (!this.cipher) {
				if (!this.helloDone) {
					this.helloDone = true
					this.deliver(frameMessage(this.responder.acceptClientHello(frame)))
					continue
				}

				const finish323 = this.responder.acceptClientFinish(frame)
				this.cipher = this.responder.transport()
				if (payloadIsLogin(finish323.clientPayload)) {
					this.deliver(frameMessage(this.cipher.encrypt(encodeNode(SUCCESS_STANZA))))
				}
				continue
			}

			const plain = this.cipher.decrypt(frame)
			const incoming = decodeNode(plain)
			const reply = this.rig.script?.(incoming, this)
			if (reply && this.cipher && this._state === 'open') {
				this.deliver(frameMessage(this.cipher.encrypt(encodeNode(reply))))
			}
		}
	}

	deliver(bytes) {
		queueMicrotask(() => {
			for (const handler of [...this.dataHandlers]) {
				handler(bytes)
			}
		})
	}

	async close() {
		if (this._state === 'closed') {
			return
		}

		this._state = 'closed'
		for (const handler of [...this.closeHandlers]) {
			handler({ code: 1000, reason: 'closed', unexpected: false })
		}
	}

	onData(handler) {
		this.dataHandlers.add(handler)
		return () => this.dataHandlers.delete(handler)
	}

	onClose(handler) {
		this.closeHandlers.add(handler)
		return () => this.closeHandlers.delete(handler)
	}

	onError(handler) {
		this.errorHandlers.add(handler)
		return () => this.errorHandlers.delete(handler)
	}

	async dispose() {
		this._state = 'closed'
		this.dataHandlers.clear()
		this.closeHandlers.clear()
		this.errorHandlers.clear()
	}
}

const makeRig = () => {
	const rootPair = generateX25519KeyPair()
	const serverIdentity = generateX25519KeyPair()
	return {
		rootPair,
		serverIdentity,
		certChain: buildChain(rootPair, serverIdentity),
		connectCount: 0,
		script: undefined
	}
}

const makeClient = (rig, options = {}) => {
	const holder = { transport: undefined }
	const client = createClient({
		url: 'ws://rig.invalid',
		certRootPublicKey: rig.rootPair.publicKey,
		certRootSerial: 0,
		credsStore: new MemoryCredsStore(),
		transportFactory: () => {
			holder.transport = new FakeTransport(rig)
			return holder.transport
		},
		reconnect: { enabled: true, maxAttempts: 0, baseDelayMs: 5, maxDelayMs: 10, jitterRatio: 0 },
		...options
	})
	return { client, holder }
}

const answerIq = (incoming) => {
	if (incoming.tag === 'iq') {
		return { tag: 'iq', attrs: { type: 'result', id: incoming.attrs.id, to: incoming.attrs.from }, content: [] }
	}

	return undefined
}

const uploadOutcome = async (mutate) => {
	const rig = makeRig()
	rig.script = answerIq
	const provider = new EngineSignalProvider(new InMemorySignalStore())
	const original = provider.ownPreKeyBundle.bind(provider)
	provider.ownPreKeyBundle = async (options) => {
		const bundle = await original(options)
		return options?.oneTimeCount > 0 ? mutate(bundle) : bundle
	}
	const { client } = makeClient(rig, { signalProvider: provider, initialCreds: registeredRaw(), reconnect: { enabled: false } })
	const uploads = []
	client.events.on('prekeys.upload', (payload) => uploads.push(payload))
	await client.connect()
	await waitFor(() => uploads.some((payload) => payload.status === 'failed' || payload.status === 'uploaded'), 30000)
	const outcome = uploads.find((payload) => payload.status === 'failed' || payload.status === 'uploaded')
	await client.end()
	return outcome
}

test('HB-915: a signed pre-key id above 2^24 is refused at upload instead of truncated', async () => {
	const outcome = await uploadOutcome((bundle) => ({
		...bundle,
		signedPreKey: { ...bundle.signedPreKey, keyId: 0x1_000_001 }
	}))
	assert.deepEqual(outcome, { status: 'failed', code: 'session/invalid-key-id' })
})

test('HB-915: a one-time pre-key id above 2^24 is refused at upload instead of truncated', async () => {
	const outcome = await uploadOutcome((bundle) => ({
		...bundle,
		preKeys: bundle.preKeys.map((key, index) => (index === 0 ? { ...key, keyId: 0x2_000_000 } : key))
	}))
	assert.deepEqual(outcome, { status: 'failed', code: 'session/invalid-key-id' })
})

test('HB-915 control: ordinary key ids still upload', async () => {
	const outcome = await uploadOutcome((bundle) => bundle)
	assert.equal(outcome.status, 'uploaded')
})

const keepalive = setInterval(() => {}, 1000)
after(() => clearInterval(keepalive))
