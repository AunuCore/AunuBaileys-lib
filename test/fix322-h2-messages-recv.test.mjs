// fix322-h2-messages-recv.test.mjs — Batch 3.0.22 group H2
// (messages receive/retry) regression tests:
// - HB-609 add. 70 (item 16): the candidate loop stopped at the
//   first non-empty container — outcomes stated in a second
//   container were reported 'missing', linked-groups listings
//   truncated. Candidates now merge (first outcome/entry wins),
//   stopping only when complete or at the cap.
// - HB-632 add. 4 (item 26): one recovered placeholder entry
//   without identity aborted the whole batch; entries are now
//   isolated and the batch returns the remembered count.
// - HB-609 add. 71 (item 39): the retry-receipt stamp was burned
//   at bundle-build time, so an aborted recovery (reset failure,
//   failed send) skipped stamp counts; the stamp is now
//   tentative until the receipt handoff confirms.
// - HB-609 add. 72 (item 40): a decrypt succeeding through an
//   alternate slot deleted only that slot's stamp series; the
//   canonical slot's series now ends too.
// - HB-723 add. 8 (item 49): a receipt carrying a present but
//   unrecorded type emitted as a delivery receipt; it now emits
//   nothing (only an absent type is delivery).
// - HB-723 add. 9 (item 51): the view-once-unavailable notice
//   carried device-form chat/participant verbatim into the event
//   and the retry-receipt target; both are canonicalised now.
// - HB-609 add. 74 (item 62): the never-committed record was
//   invisible across device spellings, so a bare-form redelivery
//   struck (and reset) a healthy session; the record now keys
//   on the bare spelling and the lookup consults it.
// - HB-1045 add. 3 (item 63): the 1:1 retry-receipt cap and
//   chain split across device spellings (2x re-send budget);
//   both now key on the bare canonical peer name.
// - HB-1038 add. 6 (item 64): a second msmsg-typed enc was
//   selected as the signal enc and shadowed the genuine msg
//   enc; msmsg-typed entries are excluded from enc selection.
// Fully offline against stub ports and the fake-server-free rigs
// the fix314/fix313/fix308 suites established.
import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { SignalError } from '../dist/esm/kernel/errors.js'
import { CommunitiesService } from '../dist/esm/services/communities.js'
import { buildOutgoing } from '../dist/esm/services/content.js'
import { GroupsService } from '../dist/esm/services/groups.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'
import { encryptMsmsgBotMessage } from '../dist/esm/services/meta-ai.js'
import { ViewOnceDownloader } from '../dist/esm/services/view-once-download.js'

const SELF = '628111@s.whatsapp.net'
const B_JID = '628222@s.whatsapp.net'
// Batch 3.0.26 items 164/165: a device suffix names a keyable
// device (0..255, HB-858 addendum 19) — the old :628005 /
// :628002 spellings are refused at the receive binding before
// the canonicalisation/record paths below can run.
const B_DEVICE = '628222:5@s.whatsapp.net'
const B_LID = '9988776655@lid'
const C_JID = '628333@s.whatsapp.net'
const GROUP = '120363001@g.us'
const enc = new TextEncoder()
const instantSleep = () => Promise.resolve()
const settle = (ms = 150) => new Promise((resolve) => setTimeout(resolve, ms))
const waitFor = async (predicate, label) => {
	for (let attempt = 0; attempt < 600; attempt++) {
		if (predicate()) return
		await new Promise((resolve) => setTimeout(resolve, 5))
	}
	throw new Error(`timed out waiting for ${label}`)
}
const pub33 = (fill) => {
	const out = new Uint8Array(33)
	out[0] = 5
	out.fill(fill, 1)
	return out
}
const node = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) {
		built.content = content
	}

	return built
}
const iqResult = (content) => node('iq', { type: 'result' }, content)

// ---- messages stub rig (fix314 shape) ----------------------------------------

class StubSignal {
	constructor() {
		this.resetPeerIds = []
		this.resetBehavior = undefined
		this.decryptBehavior = undefined
		this.groupDecryptBehavior = undefined
		this.decryptCalls = 0
	}

	async resetPeer(peerId) {
		this.resetPeerIds.push(peerId)
		if (this.resetBehavior !== undefined) {
			return this.resetBehavior(peerId)
		}
	}

	async peerSessionInfo() {
		return undefined
	}

	async encryptForPeer(_peerId, plaintext) {
		return { kind: 'msg', body: plaintext }
	}

	async decryptFromPeer(peerId, kind, body) {
		this.decryptCalls += 1
		if (this.decryptBehavior !== undefined) {
			return this.decryptBehavior(peerId, kind, body)
		}

		return buildOutgoing({ text: 'balasan' }).protoBytes
	}

	async processPeerBundle() {}

	async ownPreKeyBundle() {
		return {
			signedPreKey: { keyId: 1, keyPair: { publicKey: pub33(7), privateKey: new Uint8Array(32).fill(8) }, signature: new Uint8Array(64).fill(9) },
			preKeys: [{ keyId: 2, keyPair: { publicKey: pub33(10), privateKey: new Uint8Array(32).fill(11) } }]
		}
	}

	async identityKeyPair() {
		return { publicKey: pub33(12), privateKey: new Uint8Array(32).fill(13) }
	}

	async registrationId() {
		return 4242
	}

	async createGroupSession() {
		return { distributionMessage: new Uint8Array([1, 0xaa, 0x55]), keyId: 1 }
	}

	async processGroupDistribution() {}

	async encryptForGroup(_groupId, plaintext) {
		return plaintext
	}

	async decryptFromGroup(groupId, senderId, body) {
		if (this.groupDecryptBehavior !== undefined) {
			return this.groupDecryptBehavior(groupId, senderId, body)
		}

		return buildOutgoing({ text: 'grup' }).protoBytes
	}
}

class FakePort {
	constructor(signal, meJid) {
		this.signal = signal
		this.identity = new IdentityMap()
		this.meJid = meJid
		this.sent = []
		this.handlers = new Map()
		this.sendBehavior = undefined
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

	async query() {
		throw new Error('query is not used by these tests')
	}

	inject(injected) {
		for (const handler of [...(this.handlers.get(injected.tag) ?? [])]) {
			handler(injected)
		}
	}

	async sendNode(sentNode) {
		if (this.sendBehavior !== undefined) {
			this.sendBehavior(sentNode)
		}

		this.sent.push(sentNode)
	}

	async sendNodeTracked(sentNode) {
		if (this.sendBehavior !== undefined) {
			this.sendBehavior(sentNode)
		}

		this.sent.push(sentNode)
	}
}

const makeService = (options = {}) => {
	const signal = new StubSignal()
	const port = new FakePort(signal, SELF)
	const bus = new TypedBus()
	const events = {
		decryptFailure: [],
		escalation: [],
		upserts: [],
		commitFailed: [],
		retryNotFound: [],
		sessionResetFailed: [],
		receiptFailed: [],
		receiptUpdates: [],
		viewOnceUnavailable: [],
		metaAi: []
	}
	bus.on('messages.decrypt-failure', (event) => events.decryptFailure.push(event))
	bus.on('messages.decrypt-failure-escalation', (event) => events.escalation.push(event))
	bus.on('messages.upsert', (event) => events.upserts.push(event.message))
	bus.on('messages.commit-failed', (event) => events.commitFailed.push(event))
	bus.on('messages.retry-not-found', (event) => events.retryNotFound.push(event))
	bus.on('messages.session-reset-failed', (event) => events.sessionResetFailed.push(event))
	bus.on('messages.receipt-failed', (event) => events.receiptFailed.push(event))
	bus.on('message-receipt.update', (event) => events.receiptUpdates.push(event))
	bus.on('messages.view-once-unavailable', (event) => events.viewOnceUnavailable.push(event))
	bus.on('messages.meta-ai', (event) => events.metaAi.push(event))
	const store = options.store ?? new MemoryMessageStore()
	const service = new MessagesService(port, bus, { store, sleep: instantSleep, ...options.serviceOptions })
	service.start()
	return { signal, port, bus, events, service, store }
}

const msgNode = (from, id, attrs = {}) => ({
	tag: 'message',
	attrs: { from, id, type: 'text', ...attrs },
	content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: enc.encode(id) }]
})
const groupNode = (participant, id) => ({
	tag: 'message',
	attrs: { from: GROUP, id, type: 'text', participant },
	content: [{ tag: 'enc', attrs: { v: '2', type: 'skmsg' }, content: enc.encode(id) }]
})
const retryReceipts = (port) => port.sent.filter((sentNode) => sentNode.tag === 'receipt' && sentNode.attrs.type === 'retry')
const stampOf = (receipt) => receipt.content.find((child) => child.tag === 'retry')?.attrs.count
const truncatedProto = () => new Uint8Array([0x0a, 0x05, 0x01])

// ---- HB-609 addendum 70: candidate completeness ------------------------------

class QueryPort {
	constructor() {
		this.queries = []
		this.responder = null
		this.handlers = new Map()
	}

	async query(queriedNode) {
		this.queries.push(queriedNode)
		return this.responder(queriedNode)
	}

	sendNode() {}

	onNode(tag, handler) {
		if (!this.handlers.has(tag)) {
			this.handlers.set(tag, new Set())
		}

		this.handlers.get(tag).add(handler)
		return () => this.handlers.get(tag).delete(handler)
	}

	state() {
		return 'registered'
	}

	creds() {
		return { me: { id: SELF } }
	}
}

test('HB-609 add. 70: participantsUpdate merges a partial first container with the fuller second instead of reporting missing', async () => {
	const port = new QueryPort()
	const p1 = '628201@s.whatsapp.net'
	const p2 = '628202@s.whatsapp.net'
	const p3 = '628203@s.whatsapp.net'
	port.responder = () =>
		iqResult([
			node('add', {}, [node('participant', { jid: p1 })]),
			node('add', {}, [node('participant', { jid: p1 }), node('participant', { jid: p2 }), node('participant', { jid: p3 })])
		])
	const groups = new GroupsService(port, new TypedBus())
	const outcomes = await groups.participantsUpdate(GROUP, [p1, p2, p3], 'add')
	assert.deepEqual(outcomes, [
		{ jid: p1, status: '200' },
		{ jid: p2, status: '200' },
		{ jid: p3, status: '200' }
	])
})

test('HB-609 add. 70: the first stated outcome wins across containers, later containers only fill the gaps', async () => {
	const port = new QueryPort()
	const p1 = '628201@s.whatsapp.net'
	const p2 = '628202@s.whatsapp.net'
	port.responder = () =>
		iqResult([
			node('add', {}, [node('participant', { jid: p1, error: '403' })]),
			node('add', {}, [node('participant', { jid: p1 }), node('participant', { jid: p2 })])
		])
	const groups = new GroupsService(port, new TypedBus())
	const outcomes = await groups.participantsUpdate(GROUP, [p1, p2], 'add')
	assert.deepEqual(outcomes, [
		{ jid: p1, status: '403' },
		{ jid: p2, status: '200' }
	])
})

test('HB-609 add. 70 control: an empty first container still yields to the answer behind it', async () => {
	const port = new QueryPort()
	const p1 = '628201@s.whatsapp.net'
	port.responder = () => iqResult([node('add', {}, []), node('add', {}, [node('participant', { jid: p1 })])])
	const groups = new GroupsService(port, new TypedBus())
	assert.deepEqual(await groups.participantsUpdate(GROUP, [p1], 'add'), [{ jid: p1, status: '200' }])
})

test('HB-609 add. 70: communityFetchLinkedGroups merges a partial first listing with the fuller second', async () => {
	const port = new QueryPort()
	const g1 = '120363000000000010'
	const g2 = '120363000000000011'
	const g3 = '120363000000000012'
	port.responder = (sent) => {
		const child = sent.content[0]
		if (child.tag === 'query') {
			return iqResult([node('group', { id: '120363001', subject: 'Caller' }, [node('parent')])])
		}

		return iqResult([
			node('sub_groups', {}, [node('group', { id: g1, subject: 'One' })]),
			node('sub_groups', {}, [
				node('group', { id: g1, subject: 'One duplicate' }),
				node('group', { id: g2, subject: 'Two' }),
				node('group', { id: g3, subject: 'Three' })
			])
		])
	}
	const communities = new CommunitiesService(port)
	const result = await communities.communityFetchLinkedGroups(GROUP)
	assert.deepEqual(
		result.linkedGroups.map((entry) => entry.id),
		[`${g1}@g.us`, `${g2}@g.us`, `${g3}@g.us`]
	)
	assert.equal(result.linkedGroups[0].subject, 'One', 'the first copy of an id wins')
})

test('HB-609 add. 70: communityParticipantsUpdate merges partial containers before the missing fill', async () => {
	const port = new QueryPort()
	const p1 = '628201@s.whatsapp.net'
	const p2 = '628202@s.whatsapp.net'
	port.responder = () =>
		iqResult([
			node('add', {}, [node('participant', { jid: p1 })]),
			node('add', {}, [node('participant', { jid: p1 }), node('participant', { jid: p2 })])
		])
	const communities = new CommunitiesService(port)
	const outcomes = await communities.communityParticipantsUpdate(GROUP, [p1, p2], 'add')
	assert.deepEqual(outcomes, [
		{ jid: p1, status: '200' },
		{ jid: p2, status: '200' }
	])
})

test('HB-609 add. 70: communityRequestParticipantsList merges records across containers', async () => {
	const port = new QueryPort()
	port.responder = () =>
		iqResult([
			node('membership_approval_requests', {}, [node('membership_approval_request', { jid: '628201@s.whatsapp.net', request_time: '1700000001' })]),
			node('membership_approval_requests', {}, [
				node('membership_approval_request', { jid: '628201@s.whatsapp.net', request_time: '1700000001' }),
				node('membership_approval_request', { jid: '628202@s.whatsapp.net', request_time: '1700000002' })
			])
		])
	const communities = new CommunitiesService(port)
	const records = await communities.communityRequestParticipantsList(GROUP)
	assert.deepEqual(
		records.map((record) => record.jid),
		['628201@s.whatsapp.net', '628202@s.whatsapp.net']
	)
})

// ---- HB-632 addendum 4: placeholder batch isolation --------------------------

test('HB-632 add. 4: one identity-less recovered entry no longer aborts the placeholder batch', () => {
	const downloader = new ViewOnceDownloader(async () => new Uint8Array([5]))
	const good = {
		id: 'PH-GOOD',
		chatId: SELF,
		from: B_JID,
		fromMe: false,
		timestamp: 1_700_000_000_000,
		viewOnce: 'v2',
		content: {
			image: {
				url: 'https://mmg.whatsapp.net/vo1',
				mimetype: 'image/jpeg',
				fileSha256: new Uint8Array(32),
				mediaKey: new Uint8Array(32).fill(7)
			}
		}
	}
	const identityLess = { content: good.content }
	const remembered = downloader.onPlaceholderResend([identityLess, good])
	assert.equal(remembered, 1, 'the good entry behind the bad one is remembered')
	assert.ok(downloader.recentMessages.get(SELF, 'PH-GOOD'))
})

test('HB-632 add. 4 control: an all-good batch still remembers every entry', () => {
	const downloader = new ViewOnceDownloader(async () => new Uint8Array([5]))
	const entry = (id) => ({
		id,
		chatId: SELF,
		from: B_JID,
		fromMe: false,
		timestamp: 1_700_000_000_000,
		viewOnce: 'v2',
		content: {
			image: {
				url: 'https://mmg.whatsapp.net/vo1',
				mimetype: 'image/jpeg',
				fileSha256: new Uint8Array(32),
				mediaKey: new Uint8Array(32).fill(7)
			}
		}
	})
	assert.equal(downloader.onPlaceholderResend([entry('PH-A'), entry('PH-B')]), 2)
})

// ---- HB-609 addendum 71: stamp survives aborted attempts ---------------------

test('HB-609 add. 71: a reset-aborted recovery does not burn the retry stamp', async () => {
	const { signal, port, events, service } = makeService()
	let resetAttempts = 0
	signal.resetBehavior = () => {
		resetAttempts += 1
		if (resetAttempts === 1) {
			throw new SignalError('reset-failed', 'stub reset failure')
		}
	}
	signal.decryptBehavior = () => {
		throw new SignalError('decrypt-failed', 'stub failure')
	}
	// Batch 3.1.2 amendment (fix1939): redeliveries of one id
	// no longer advance the strike run, so reaching the
	// recovery threshold takes three distinct failing ids.
	for (let i = 0; i < 3; i++) {
		port.inject(msgNode(B_JID, `STAMP-1-${i}`))
	}

	await waitFor(() => events.sessionResetFailed.length === 1, 'the aborted recovery surfaced')
	// fix1758 amendment: the two below-threshold failures drew
	// their bundled receipts; the aborted threshold attempt
	// itself still issued none and burned no stamp.
	// Batch 3.1.2 amendment (fix1939): the stamp series is per
	// message id, so each distinct id's first receipt carries
	// stamp 1 — the threshold id STAMP-1-2 has no receipt yet.
	assert.equal(retryReceipts(port).length, 2, 'only the below-threshold receipts left; none from the aborted attempt (fix1758)')
	assert.deepEqual(retryReceipts(port).map((n) => stampOf(n)), ['1', '1'])
	assert.equal(retryReceipts(port).some((n) => n.attrs.id === 'STAMP-1-2'), false, 'no receipt for the threshold id from the aborted attempt')
	// Two more distinct failures re-arm the run, then the
	// threshold id itself fails again at the next multiple.
	port.inject(msgNode(B_JID, 'STAMP-1-3'))
	port.inject(msgNode(B_JID, 'STAMP-1-4'))
	port.inject(msgNode(B_JID, 'STAMP-1-2'))

	await waitFor(() => retryReceipts(port).length === 5, 'the retried recovery receipt left')
	// The retried recovery receipt for the threshold id is its
	// series' first: stamp 1, proving the aborted attempt
	// burned no stamp in that series.
	const thresholdReceipt = retryReceipts(port).find((n) => n.attrs.id === 'STAMP-1-2')
	assert.ok(thresholdReceipt, 'the retried recovery receipt left for the threshold id')
	assert.equal(stampOf(thresholdReceipt), '1', 'no stamp burned by the aborted attempt (fix1758)')
	service.dispose()
})

test('HB-609 add. 71: a transport-failed recovery receipt does not burn the stamp', async () => {
	const { signal, port, events, service } = makeService()
	let receiptSends = 0
	port.sendBehavior = (sentNode) => {
		if (sentNode.tag === 'receipt' && sentNode.attrs.type === 'retry') {
			receiptSends += 1
			if (receiptSends === 1) {
				throw new Error('stub transport failure')
			}
		}
	}
	signal.decryptBehavior = () => {
		throw new SignalError('no-session', 'stub: no session record')
	}
	port.inject(msgNode(B_JID, 'STAMP-2'))
	await waitFor(() => events.receiptFailed.length === 1, 'the failed receipt send surfaced')
	assert.equal(retryReceipts(port).length, 0)
	port.inject(msgNode(B_JID, 'STAMP-2'))
	await waitFor(() => retryReceipts(port).length === 1, 'the second load-phase receipt left')
	assert.equal(stampOf(retryReceipts(port)[0]), '1', 'the first issued receipt carries count 1')
	service.dispose()
})

test('HB-609 add. 71 control: consecutive issued receipts still advance the stamp', async () => {
	const { signal, port, service } = makeService()
	signal.decryptBehavior = () => {
		throw new SignalError('no-session', 'stub: no session record')
	}
	port.inject(msgNode(B_JID, 'STAMP-3'))
	await waitFor(() => retryReceipts(port).length === 1, 'first receipt left')
	port.inject(msgNode(B_JID, 'STAMP-3'))
	await waitFor(() => retryReceipts(port).length === 2, 'second receipt left')
	assert.equal(stampOf(retryReceipts(port)[0]), '1')
	assert.equal(stampOf(retryReceipts(port)[1]), '2')
	service.dispose()
})

// ---- HB-609 addendum 72: alternate-slot success ends the canonical series ----

test('HB-609 add. 72: a decrypt via the alternate slot ends the canonical stamp series', async () => {
	class FlakyStore extends MemoryMessageStore {
		constructor() {
			super()
			this.failUpsert = false
		}

		upsert(chatId, message) {
			if (this.failUpsert) {
				throw new Error('stub store commit failure')
			}

			super.upsert(chatId, message)
		}
	}

	const store = new FlakyStore()
	const { signal, port, events, service } = makeService({ store })
	port.identity.link(B_JID, B_LID)
	// Phase 1: canonical-slot failures escalate. fix1758
	// amendment: each failure draws a receipt, so the
	// escalation receipt is the third (stamp 3).
	signal.decryptBehavior = () => {
		throw new SignalError('decrypt-failed', 'stub failure')
	}
	for (let i = 0; i < 3; i++) {
		port.inject(msgNode(B_JID, 'ALT-1'))
	}

	await waitFor(() => retryReceipts(port).length === 3, 'the escalation receipt left')
	assert.equal(stampOf(retryReceipts(port)[2]), '3')
	// Phase 2: the canonical slot is state-absent, the alternate
	// (raw LID) slot decrypts — but the commit throws, so the
	// message stays uncommitted with a recoverable record.
	signal.decryptBehavior = (peerId) => {
		if (peerId === 'lid-9988776655.0') {
			return buildOutgoing({ text: 'pulih' }).protoBytes
		}

		throw new SignalError('no-session', 'stub: no session record')
	}
	store.failUpsert = true
	port.inject(msgNode(B_LID, 'ALT-1'))
	await waitFor(() => events.commitFailed.length === 1, 'the commit failure surfaced')
	store.failUpsert = false
	// Phase 3: the redelivery replays against the consumed key;
	// the recoverable record draws the load-phase receipt. The
	// message DID decrypt successfully in phase 2, so its stamp
	// series is over and this receipt starts at 1 again.
	signal.decryptBehavior = () => {
		throw new SignalError('replayed-message', 'stub: ratchet key already consumed')
	}
	port.inject(msgNode(B_JID, 'ALT-1'))
	await waitFor(() => retryReceipts(port).length === 4, 'the replay recovery receipt left')
	assert.equal(stampOf(retryReceipts(port)[3]), '1', 'the series restarted at 1 after the alternate-slot success')
	service.dispose()
})

// ---- HB-723 addendum 8: present-but-unrecorded receipt type ------------------

test('HB-723 add. 8: a receipt with a present unrecorded type emits no delivery update', async () => {
	const { port, events, service } = makeService()
	port.inject({ tag: 'receipt', attrs: { from: B_JID, id: 'RC-1', type: 'future-type' } })
	await settle()
	assert.equal(events.receiptUpdates.length, 0, 'an unrecorded type is not a delivery')
	service.dispose()
})

test('HB-723 add. 8: an unrecorded type also suppresses the participants form', async () => {
	const { port, events, service } = makeService()
	port.inject({
		tag: 'receipt',
		attrs: { from: GROUP, id: 'RC-2', type: 'future-type' },
		content: [
			{
				tag: 'participants',
				attrs: {},
				content: [{ tag: 'participant', attrs: { key: B_JID, message_id: 'RC-2' } }]
			}
		]
	})
	await settle()
	assert.equal(events.receiptUpdates.length, 0)
	service.dispose()
})

test('HB-723 add. 8 controls: an absent type is delivery and a recorded type rides through', async () => {
	const { port, events, service } = makeService()
	port.inject({ tag: 'receipt', attrs: { from: B_JID, id: 'RC-3' } })
	port.inject({ tag: 'receipt', attrs: { from: B_JID, id: 'RC-4', type: 'read' } })
	await waitFor(() => events.receiptUpdates.length === 2, 'both recorded receipts emitted')
	assert.deepEqual(events.receiptUpdates[0].receipts, [{ chatId: B_JID, messageId: 'RC-3' }])
	assert.deepEqual(events.receiptUpdates[1].receipts, [{ chatId: B_JID, messageId: 'RC-4', type: 'read' }])
	service.dispose()
})

// ---- HB-723 addendum 9: view-once notice canonicalisation --------------------

test('HB-723 add. 9: a device-form view-once notice emits and receipts under the canonical chat', async () => {
	const { port, events, service } = makeService({ serviceOptions: { viewOnceResend: true } })
	// Batch 3.0.26 item 39 (HB-723 addendum 11): the
	// participant is bound to the chat like every other
	// receipt surface — the old fixture named a third
	// party (628333) on this 1:1 chat, a false
	// attribution the bound now refuses. The participant
	// rides another device of the chat peer, so the
	// addendum-9 canonicalisation facet (device-form
	// chat AND participant) stands.
	port.inject({
		tag: 'notification',
		attrs: { type: 'view_once_unavailable_fanout', from: B_DEVICE, id: 'VO-9', participant: '628222:2@s.whatsapp.net' }
	})
	await waitFor(() => events.viewOnceUnavailable.length === 1, 'the notice surfaced')
	assert.deepEqual(events.viewOnceUnavailable[0].key, { chatId: B_JID, id: 'VO-9', participant: B_JID })
	const asks = retryReceipts(port)
	assert.equal(asks.length, 1)
	assert.equal(asks[0].attrs.to, B_JID, 'the retry ask addresses the chat, not one device')
	assert.equal(asks[0].attrs.participant, B_JID)
	// Addendum 11 pin: a third-party participant on the
	// 1:1 chat emits nothing and draws no retry ask.
	port.inject({
		tag: 'notification',
		attrs: { type: 'view_once_unavailable_fanout', from: B_DEVICE, id: 'VO-9B', participant: '628333:2@s.whatsapp.net' }
	})
	await settle(200)
	assert.equal(events.viewOnceUnavailable.length, 1, 'the unbound participant notice is refused')
	assert.equal(retryReceipts(port).length, 1)
	service.dispose()
})

// ---- HB-609 addendum 74: record across device spellings ----------------------

test('HB-609 add. 74: a bare-form redelivery finds the device-form parse-failure record and never strikes', async () => {
	const { signal, port, events, service } = makeService()
	signal.decryptBehavior = () => truncatedProto()
	port.inject(msgNode(B_DEVICE, 'DEV-1'))
	await waitFor(() => events.decryptFailure.length === 1, 'the parse failure surfaced')
	signal.decryptBehavior = () => {
		throw new SignalError('decrypt-failed', 'stub: ratchet key consumed')
	}
	for (let i = 0; i < 3; i++) {
		port.inject(msgNode(B_JID, 'DEV-1'))
	}

	await settle(250)
	assert.equal(events.escalation.length, 0, 'the known-uncommitted redelivery never escalates')
	assert.deepEqual(signal.resetPeerIds, [], 'the healthy session is never reset')
	assert.equal(retryReceipts(port).length, 0)
	service.dispose()
})

test('HB-609 add. 74: the group facet — a bare participant redelivery finds the device-form record', async () => {
	const { signal, port, events, service } = makeService()
	signal.groupDecryptBehavior = () => truncatedProto()
	port.inject(groupNode(B_DEVICE, 'DEV-G1'))
	await waitFor(() => events.decryptFailure.length === 1, 'the group parse failure surfaced')
	signal.groupDecryptBehavior = () => {
		throw new SignalError('decrypt-failed', 'stub: sender key consumed')
	}
	for (let i = 0; i < 3; i++) {
		port.inject(groupNode(B_JID, 'DEV-G1'))
	}

	await settle(250)
	assert.equal(events.escalation.length, 0, 'the group redelivery never escalates')
	service.dispose()
})

test('HB-609 add. 74 control: failures of a different message still strike and escalate', async () => {
	const { signal, port, events, service } = makeService()
	signal.decryptBehavior = () => truncatedProto()
	port.inject(msgNode(B_DEVICE, 'DEV-2'))
	await waitFor(() => events.decryptFailure.length === 1, 'the parse failure surfaced')
	signal.decryptBehavior = () => {
		throw new SignalError('decrypt-failed', 'stub failure')
	}
	// Batch 3.1.2 amendment (fix1939): the strike run advances
	// per distinct failing id — three redeliveries of one
	// other id would no longer escalate, so the control fails
	// three different messages, each unlike the DEV-2 record.
	for (let i = 0; i < 3; i++) {
		port.inject(msgNode(B_JID, `DEV-OTHER-${i}`))
	}

	await waitFor(() => events.escalation.length === 1, 'a genuinely failing message still escalates')
	service.dispose()
})

// ---- HB-1045 addendum 3: one retry budget across device spellings ------------

test('HB-1045 add. 3: companion and primary retry receipts share one re-send budget', async () => {
	const { port, events, service } = makeService()
	await service.send(B_JID, { text: 'tersimpan' }, { messageId: 'CAP-DEV' })
	const framesBefore = port.sent.filter((sentNode) => sentNode.tag === 'message').length
	const forms = [B_DEVICE, B_JID, B_DEVICE, B_JID, B_DEVICE, B_JID, B_DEVICE, B_JID]
	for (const from of forms) {
		port.inject({ tag: 'receipt', attrs: { from, id: 'CAP-DEV', type: 'retry' } })
	}

	await waitFor(
		() => events.retryNotFound.filter((event) => event.reason === 'retry-limit').length >= 1,
		'the shared budget refuses past the cap'
	)
	await settle(250)
	const resends = port.sent.filter((sentNode) => sentNode.tag === 'message').length - framesBefore
	assert.equal(resends, 5, 'one message earns five re-sends total across both spellings, not ten')
	assert.equal(events.retryNotFound.filter((event) => event.reason === 'retry-limit').length, 3)
	service.dispose()
})

// ---- HB-1038 addendum 6: second msmsg enc must not shadow the msg enc --------

const botKeyBytes = new Uint8Array(32).fill(7)
const msmsgEnc = (id) => ({
	tag: 'enc',
	attrs: { v: '2', type: 'msmsg' },
	content: encryptMsmsgBotMessage({
		plaintext: buildOutgoing({ text: 'bot says hi' }).protoBytes,
		secret: botKeyBytes,
		iv: new Uint8Array(12).fill(3),
		messageId: id,
		targetJid: SELF
	})
})

test('HB-1038 add. 6: two msmsg encs do not shadow the genuine msg enc behind them', async () => {
	const { signal, port, events, service } = makeService({ serviceOptions: { botMessageSecret: () => botKeyBytes } })
	signal.decryptBehavior = (_peerId, kind) => {
		if (kind === 'msmsg') {
			throw new SignalError('unsupported-kind', 'stub: msmsg is not a signal kind')
		}

		return buildOutgoing({ text: 'asli' }).protoBytes
	}
	port.inject({
		tag: 'message',
		attrs: { from: B_JID, id: 'MS-1', type: 'text' },
		content: [msmsgEnc('MS-1'), msmsgEnc('MS-1'), { tag: 'enc', attrs: { v: '2', type: 'msg' }, content: enc.encode('MS-1') }]
	})
	await waitFor(() => events.upserts.length === 1, 'the genuine msg enc committed')
	assert.equal(events.upserts[0].id, 'MS-1')
	service.dispose()
})

test('HB-1038 add. 6: a bot-only stanza with two msmsg encs takes the bot path, not unsupported-kind', async () => {
	const { signal, port, events, service } = makeService({ serviceOptions: { botMessageSecret: () => botKeyBytes } })
	signal.decryptBehavior = (_peerId, kind) => {
		if (kind === 'msmsg') {
			throw new SignalError('unsupported-kind', 'stub: msmsg is not a signal kind')
		}

		return buildOutgoing({ text: 'asli' }).protoBytes
	}
	port.inject({
		tag: 'message',
		attrs: { from: B_JID, id: 'MS-2', type: 'text' },
		content: [msmsgEnc('MS-2'), msmsgEnc('MS-2')]
	})
	await waitFor(() => events.metaAi.length === 1, 'the bot payload announced through the bot path')
	assert.equal(events.decryptFailure.length, 0, 'no unsupported-kind failure surfaced')
	service.dispose()
})
