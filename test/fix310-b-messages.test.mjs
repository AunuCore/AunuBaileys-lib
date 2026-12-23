// fix310-b-messages.test.mjs — Batch B regression tests for release
// 3.0.10 (messages service):
// - HB-549 add. 11: the group distribution bundle lookup also
//   consults the member's linked ALTERNATE forms — a bundle keyed
//   by the LID form is found when the member is named by the
//   canonical PN form (canonical and raw keys coincide there).
// - HB-549 add. 12: the 1:1 alternate-form decrypt fallback also
//   runs when the stanza arrived under the CANONICAL form (the
//   group arm of add. 10 finally has its 1:1 mirror).
// - HB-549 add. 13: the 1:1 encrypt lookup is canonicalised, with
//   an alternate-form fallback on no-session, mirroring the group
//   site's add. 4 fix.
// - HB-696 add. 2: the bot-only branch passes isGroup||isBroadcast
//   to sendReceipt, so a broadcast poster's delivery receipt names
//   the poster in `participant`.
// - HB-698 add. 11: sendOnce threads lockGenerations into the
//   group distribution leg; a dispose+restart during the
//   distribution encrypt lets no distribution frame leave.
// - HB-698 add. 12: the group retry-receipt leg snapshots the
//   generation at handler start and passes it to the distribution.
// - HB-698 add. 13: in-flight retry-receipt handlers check
//   disposed after their awaits — no post-dispose bus emits.
// - HB-698 add. 14: a decrypt discarded by the post-decrypt
//   disposed check still leaves its never-committed record, so
//   its redeliveries are recognised and never escalate.
// - HB-746 add. 1: send() refuses a broadcast target up front
//   with a structured error, before the lock, no dead letter.
// - HB-790 add. 4: the group self-filter compares form SETS
//   (canonical + raw + linked alternates of both sides).
// - HB-809 + add. 1-4: caller-input pre-frame errors (content/*,
//   identity/*, messages/group-members-required) are never
//   recorded as dead letters; a genuine delivery failure still is.
// - HB-932: signal/invalid-bundle is permanent on the send path
//   and excluded from dead letters as a caller-input error.
// - HB-684 add. 3: retry receipts from ourselves (either address
//   form, 1:1 or group participant) are dropped before any bundle
//   parse/injection or event.
// - HB-885 add. 3: a direct-form group retry receipt keys its
//   chain on the MEMBER (named in `from`), not the group.
// - HB-885 add. 4: retry chain keys are canonicalised — one peer
//   under both linked forms shares ONE chain.
// - HB-627 add. 3: a consumed message key is classified
//   signal/replayed-message by the provider and never strikes or
//   escalates in the service.
import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { SignalError, TransportError } from '../dist/esm/kernel/errors.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'
import { buildOutgoing } from '../dist/esm/services/content.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { encryptMsmsgBotMessage } from '../dist/esm/services/meta-ai.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'

const A_JID = '628111@s.whatsapp.net'
const A_LID = '100000000000001@lid'
const A_ID = '628111'
const B_JID = '628222@s.whatsapp.net'
const B_LID = '100000000000002@lid'
const B_ID = '628222'
const B_LID_ID = '100000000000002'
const C_JID = '628333@s.whatsapp.net'
const C_ID = '628333'
const GROUP = '120363001@g.us'
const BROADCAST = 'status@broadcast'
const instantSleep = async () => {}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const settle = (ms = 50) => sleep(ms)

const waitFor = async (predicate, label) => {
	for (let i = 0; i < 600; i++) {
		if (predicate()) {
			return
		}

		await sleep(5)
	}

	throw new Error(`timed out waiting for ${label}`)
}
const codeOf = (err) => (err && typeof err === 'object' && 'code' in err ? String(err.code) : '(no code)')
const outcomeOf = (promise) => promise.then(() => '(resolved)', (err) => codeOf(err))

// ---- stub rig (fix305 style, extended) -----------------------------------------

class FakePort {
	constructor(signal, meJid) {
		this.signal = signal
		this.identity = new IdentityMap()
		this.sent = []
		this.handlers = new Map()
		this.meJid = meJid
		this.trackedError = undefined
	}

	sendNode(node) {
		this.sent.push(node)
	}

	async sendNodeTracked(node) {
		if (this.trackedError !== undefined) {
			throw this.trackedError
		}

		this.sent.push(node)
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
		return () => { set.delete(handler) } // fix2024: void ack (delete boolean is a refused primitive ack)
	}

	state() {
		return 'registered'
	}

	creds() {
		return this.meJid ? { me: { id: this.meJid } } : undefined
	}

	inject(node) {
		for (const handler of [...(this.handlers.get(node.tag) ?? [])]) {
			handler(node)
		}
	}

	messages() {
		return this.sent.filter((node) => node.tag === 'message')
	}

	messagesTo(jid) {
		return this.messages().filter((node) => node.attrs.to === jid)
	}

	receipts() {
		return this.sent.filter((node) => node.tag === 'receipt')
	}
}

class StubSignal {
	constructor() {
		this.plaintext = buildOutgoing({ text: 'halo masuk' }).protoBytes
		this.encryptPeerIds = []
		this.bundlePeerIds = []
		this.resetPeerIds = []
		this.decryptPeerIds = []
		// peerIds whose encrypt throws a no-session SignalError
		// until a bundle is processed for that exact peer id.
		this.noSessionPeers = new Set()
		this.decryptFailForPeerIds = new Set()
		this.decryptErrorCode = undefined
		this.decryptGate = undefined
		this.bundleGate = undefined
		this.groupSessionGate = undefined
		this.groupSessionCalls = 0
		// peerId -> promise parked inside that peer's encrypt.
		this.gateByPeer = new Map()
	}

	async createGroupSession() {
		this.groupSessionCalls += 1
		if (this.groupSessionGate !== undefined) {
			await this.groupSessionGate
		}

		return { distributionMessage: new Uint8Array([1, 0xaa, 0x55]), keyId: 1 }
	}

	async encryptForGroup(_groupId, plaintext) {
		return plaintext
	}

	async decryptFromGroup() {
		return this.plaintext
	}

	async processGroupDistribution() {}

	async encryptForPeer(peerId, protoBytes) {
		this.encryptPeerIds.push(peerId)
		const gate = this.gateByPeer.get(peerId)
		if (gate !== undefined) {
			this.gateByPeer.delete(peerId)
			await gate
		}

		if (this.noSessionPeers.has(peerId)) {
			throw new SignalError('encrypt-failed', 'failed to encrypt for peer: No session record')
		}

		return { kind: 'msg', body: protoBytes }
	}

	async processPeerBundle(peerId, bundle) {
		if (this.bundleGate !== undefined) {
			await this.bundleGate
		}

		if (bundle !== undefined && bundle !== null && typeof bundle === 'object' && bundle.invalidBundle === true) {
			throw new SignalError('invalid-bundle', 'stub: bundle signature invalid')
		}

		this.bundlePeerIds.push(peerId)
		this.noSessionPeers.delete(peerId)
	}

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

	async resetPeer(peerId) {
		this.resetPeerIds.push(peerId)
	}

	async decryptFromPeer(peerId, _kind, _body) {
		this.decryptPeerIds.push(peerId)
		if (this.decryptGate !== undefined) {
			await this.decryptGate
		}

		if (this.decryptErrorCode !== undefined) {
			throw new SignalError(this.decryptErrorCode, 'stub: classified decrypt failure')
		}

		if (this.decryptFailForPeerIds.has(peerId)) {
			throw new SignalError('decrypt-failed', 'stub: No session record')
		}

		return this.plaintext
	}
}

const collectEvents = (bus) => {
	const events = {
		upserts: [],
		metaAi: [],
		decryptFailures: [],
		escalations: [],
		retryNotFound: [],
		receiptFailed: [],
		distributionFailed: [],
		retryOverflow: [],
		deadLetter: []
	}
	bus.on('messages.upsert', ({ message }) => events.upserts.push(message))
	bus.on('messages.meta-ai', (e) => events.metaAi.push(e))
	bus.on('messages.decrypt-failure', (e) => events.decryptFailures.push(e))
	bus.on('messages.decrypt-failure-escalation', (e) => events.escalations.push(e))
	bus.on('messages.retry-not-found', (e) => events.retryNotFound.push(e))
	bus.on('messages.receipt-failed', (e) => events.receiptFailed.push(e))
	bus.on('messages.distribution-failed', (e) => events.distributionFailed.push(e))
	bus.on('messages.retry-receipt-overflow', (e) => events.retryOverflow.push(e))
	bus.on('messages.dead-letter', (e) => events.deadLetter.push(e))
	return events
}

const makeService = (options = {}) => {
	const signal = new StubSignal()
	const port = new FakePort(signal, options.meJid ?? A_JID)
	const bus = new TypedBus()
	const events = collectEvents(bus)
	const store = options.store ?? new MemoryMessageStore()
	const service = new MessagesService(port, bus, {
		store,
		sleep: instantSleep,
		...(options.botMessageSecret !== undefined ? { botMessageSecret: options.botMessageSecret } : {})
	})
	service.start()
	return { signal, port, bus, events, store, service }
}

const seedOutbound = (store, chatId, id, text = 'halo') => {
	store.upsert(chatId, { id, chatId, from: A_JID, fromMe: true, content: { text }, timestamp: 1_700_000_000_000 })
}

const incomingTextNode = (from, id, extraAttrs = {}) => ({
	tag: 'message',
	attrs: { from, id, type: 'text', ...extraAttrs },
	content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: new Uint8Array([1, 2, 3]) }]
})

const beBytes = (value, length) => {
	const out = new Uint8Array(length)
	let remaining = value
	for (let i = length - 1; i >= 0; i--) {
		out[i] = remaining & 0xff
		remaining = Math.floor(remaining / 256)
	}

	return out
}

const retryBundleChildren = () => [
	{ tag: 'registration', attrs: {}, content: beBytes(4242, 4) },
	{
		tag: 'keys',
		attrs: {},
		content: [
			{ tag: 'type', attrs: {}, content: new Uint8Array([5]) },
			{ tag: 'identity', attrs: {}, content: new Uint8Array(32).fill(7) },
			{
				tag: 'skey',
				attrs: {},
				content: [
					{ tag: 'id', attrs: {}, content: beBytes(1, 3) },
					{ tag: 'value', attrs: {}, content: new Uint8Array(32).fill(8) },
					{ tag: 'signature', attrs: {}, content: new Uint8Array(64).fill(9) }
				]
			},
			{
				tag: 'prekey',
				attrs: {},
				content: [
					{ tag: 'id', attrs: {}, content: beBytes(2, 3) },
					{ tag: 'value', attrs: {}, content: new Uint8Array(32).fill(10) }
				]
			}
		]
	}
]

const retryReceiptNode = (attrs, withBundle = false) => ({
	tag: 'receipt',
	attrs: { type: 'retry', ...attrs },
	content: withBundle ? retryBundleChildren() : []
})

// ---- HB-549 addendum 11 ---------------------------------------------------------

test('HB-549 add. 11: a group bundle keyed by the member\u2019s LID form is found when the member is named by PN', async () => {
	const { signal, port, service } = makeService()
	port.identity.link(B_JID, B_LID)
	signal.noSessionPeers.add(B_ID)
	signal.noSessionPeers.add(`${B_ID}.0`)
	// HB-549 addendum 17: the alternate-form slots are walked
	// before bundle establishment — mark the LID slot
	// sessionless too so this test still pins the bundle
	// lookup it exists for.
	signal.noSessionPeers.add(`${B_ID}.1`)
	signal.noSessionPeers.add(`lid-${B_LID_ID}.0`)
	signal.noSessionPeers.add(`${B_LID_ID}.0`)
	// Batch 3.1.1 amendment (fix1775): the alternate form's
	// legacy slots joined the walk — mark them sessionless
	// too so the bundle lookup stays what is pinned.
	signal.noSessionPeers.add(`lid-${B_LID_ID}.1`)
	signal.noSessionPeers.add(`${B_LID_ID}.1`)
	await service.send(GROUP, { text: 'grup' }, { groupMembers: [B_JID], groupPeerBundles: { [B_LID_ID]: { registrationId: 7 } } })
	assert.deepEqual(signal.bundlePeerIds, [`${B_ID}.0`], 'the alternate-keyed bundle was consumed for the canonical peer')
	assert.ok(port.messagesTo(B_JID).length >= 1, 'the distribution left')
	service.dispose()
})

// ---- HB-549 addendum 12 ---------------------------------------------------------

test('HB-549 add. 12: a 1:1 stanza arriving under the canonical form falls back to the alternate-form session', async () => {
	const { signal, port, events, service } = makeService()
	port.identity.link(B_JID, B_LID)
	signal.decryptFailForPeerIds.add(B_ID)
	signal.decryptFailForPeerIds.add(`${B_ID}.0`)
	signal.decryptFailForPeerIds.add(`${B_ID}.1`)
	port.inject(incomingTextNode(B_JID, 'A12-1'))
	await waitFor(() => events.upserts.length === 1, 'message committed via the alternate-form session')
	assert.deepEqual(signal.decryptPeerIds, [`${B_ID}.0`, `lid-${B_LID_ID}.0`], 'canonical tried first, linked alternate second')
	assert.equal(events.escalations.length, 0)
	service.dispose()
})

// ---- HB-549 addendum 13 ---------------------------------------------------------

test('HB-549 add. 13: a 1:1 send to the LID form encrypts under the canonical PN session', async () => {
	const { signal, port, service } = makeService()
	port.identity.link(B_JID, B_LID)
	signal.noSessionPeers.add(B_LID_ID)
	await service.send(B_LID, { text: 'halo' }, { messageId: 'A13-1' })
	assert.deepEqual(signal.encryptPeerIds, [`${B_ID}.0`], 'the encrypt lookup was canonicalised, never the raw LID form')
	assert.equal(port.messagesTo(B_LID).length, 1)
	service.dispose()
})

test('HB-549 add. 13 mirror: a 1:1 send to PN falls back to a session held only under the LID form', async () => {
	const { signal, port, service } = makeService()
	port.identity.link(B_JID, B_LID)
	signal.noSessionPeers.add(B_ID)
	signal.noSessionPeers.add(`${B_ID}.0`)
	signal.noSessionPeers.add(`${B_ID}.1`)
	await service.send(B_JID, { text: 'halo' }, { messageId: 'A13-2' })
	assert.deepEqual(signal.encryptPeerIds, [`${B_ID}.0`, `lid-${B_LID_ID}.0`], 'canonical tried first, alternate form second')
	assert.equal(port.messagesTo(B_JID).length, 1)
	service.dispose()
})

// ---- HB-696 addendum 2 ------------------------------------------------------------

test('HB-696 add. 2: a bot-only broadcast stanza\u2019s delivery receipt names the poster in participant', async () => {
	const botSecret = new Uint8Array(32).fill(7)
	const botOnly = (attrs, id) => ({
		tag: 'message',
		attrs: { id, type: 'text', ...attrs },
		content: [
			{
				tag: 'msmsg',
				attrs: {},
				content: encryptMsmsgBotMessage({
					plaintext: buildMessageProto({ text: 'bot says hi' }),
					secret: botSecret,
					iv: new Uint8Array(12).fill(3),
					messageId: id,
					targetJid: A_JID
				})
			}
		]
	})
	const { port, events, service } = makeService({ botMessageSecret: () => botSecret })

	port.inject(botOnly({ from: BROADCAST, participant: B_JID }, 'BOT-BC-1'))
	await waitFor(() => events.metaAi.length === 1, 'broadcast bot payload announced')
	const bcReceipt = port.receipts().find((n) => n.attrs.id === 'BOT-BC-1')
	assert.ok(bcReceipt, 'a delivery receipt left for the broadcast stanza')
	assert.equal(bcReceipt.attrs.participant, B_JID, 'the broadcast receipt names the poster')
	assert.equal(bcReceipt.attrs.to, BROADCAST)

	// Control: a group bot stanza keeps its participant; a 1:1 bot
	// stanza correctly carries none.
	port.inject(botOnly({ from: GROUP, participant: B_JID }, 'BOT-G-1'))
	await waitFor(() => events.metaAi.length === 2, 'group bot payload announced')
	assert.equal(port.receipts().find((n) => n.attrs.id === 'BOT-G-1')?.attrs.participant, B_JID)
	port.inject(botOnly({ from: B_JID }, 'BOT-11-1'))
	await waitFor(() => events.metaAi.length === 3, '1:1 bot payload announced')
	assert.equal(port.receipts().find((n) => n.attrs.id === 'BOT-11-1')?.attrs.participant, undefined)
	service.dispose()
})

// ---- HB-698 addendum 11 -----------------------------------------------------------

test('HB-698 add. 11: dispose+restart during the distribution encrypt lets no distribution frame leave', async () => {
	const { signal, port, service } = makeService()
	let release
	signal.gateByPeer.set(`${B_ID}.0`, new Promise((resolve) => { release = resolve }))
	const outcome = outcomeOf(service.send(GROUP, { text: 'grup' }, { groupMembers: [B_JID], messageId: 'A11-1' }))
	await waitFor(() => signal.encryptPeerIds.length >= 1, 'distribution encrypt in flight')
	service.dispose()
	service.start()
	release()
	assert.equal(await outcome, 'messages/disposed', 'the stale send is refused by the main guard, as before')
	assert.equal(port.messagesTo(B_JID).length, 0, 'no distribution frame left under the detached lock')
	service.dispose()
})

test('HB-698 add. 11 control: the same group send without a dispose distributes and sends', async () => {
	const { port, service } = makeService()
	await service.send(GROUP, { text: 'grup' }, { groupMembers: [B_JID], messageId: 'A11-C' })
	assert.equal(port.messagesTo(B_JID).length, 1, 'the distribution left')
	assert.equal(port.messagesTo(GROUP).length, 1, 'the group frame left')
	service.dispose()
})

// ---- HB-698 addendum 12 -----------------------------------------------------------

test('HB-698 add. 12: dispose+restart during a group retry receipt\u2019s distribution encrypt lets no frame leave', async () => {
	const { signal, port, service } = makeService()
	await service.send(GROUP, { text: 'grup' }, { groupMembers: [B_JID], messageId: 'A12-SEED' })
	const seeded = port.messagesTo(B_JID).length
	assert.equal(seeded, 1)
	let release
	signal.gateByPeer.set(`${B_ID}.0`, new Promise((resolve) => { release = resolve }))
	port.inject(retryReceiptNode({ to: GROUP, participant: B_JID, id: 'A12-R1' }))
	await waitFor(() => signal.encryptPeerIds.length >= 2, 'receipt distribution encrypt in flight')
	service.dispose()
	service.start()
	release()
	await settle()
	assert.equal(port.messagesTo(B_JID).length, seeded, 'no distribution frame left from the pre-restart handler')
	service.dispose()
})

// ---- HB-698 addendum 13 -----------------------------------------------------------

test('HB-698 add. 13 T1: dispose during a 1:1 retry re-send encrypt — no receipt-failed emit from the dead service', async () => {
	const { signal, port, events, store, service } = makeService()
	seedOutbound(store, B_JID, 'T1-1')
	let release
	signal.gateByPeer.set(`${B_ID}.0`, new Promise((resolve) => { release = resolve }))
	port.inject(retryReceiptNode({ from: B_JID, id: 'T1-1' }))
	await waitFor(() => signal.encryptPeerIds.length >= 1, 're-send encrypt in flight')
	service.dispose()
	release()
	await settle()
	assert.equal(events.receiptFailed.length, 0, 'no post-dispose receipt-failed emit')
	assert.equal(port.messagesTo(B_JID).length, 0, 'no frame left')
})

test('HB-698 add. 13 T2: dispose during a retry bundle injection — no retry-not-found emit from the dead service', async () => {
	const { signal, port, events, service } = makeService()
	let release
	signal.bundleGate = new Promise((resolve) => { release = resolve })
	port.inject(retryReceiptNode({ from: B_JID, id: 'T2-UNKNOWN' }, true))
	await settle(20)
	service.dispose()
	release()
	await settle()
	assert.equal(events.retryNotFound.length, 0, 'no post-dispose retry-not-found emit')
	service.dispose()
})

test('HB-698 add. 13 T2 control: the same unknown-id receipt with bundle IS answered retry-not-found when alive', async () => {
	const { port, events, service } = makeService()
	port.inject(retryReceiptNode({ from: B_JID, id: 'T2C-UNKNOWN' }, true))
	await waitFor(() => events.retryNotFound.length === 1, 'retry-not-found answered')
	service.dispose()
})

test('HB-698 add. 13 T3: dispose during a group receipt\u2019s createGroupSession — no distribution-failed emit', async () => {
	const { signal, port, events, service } = makeService()
	await service.send(GROUP, { text: 'grup' }, { groupMembers: [B_JID], messageId: 'T3-SEED' })
	let release
	signal.groupSessionGate = new Promise((resolve) => { release = resolve })
	port.inject(retryReceiptNode({ to: GROUP, participant: B_JID, id: 'T3-R1' }))
	await waitFor(() => signal.groupSessionCalls >= 2, 'createGroupSession in flight')
	service.dispose()
	release()
	await settle()
	assert.equal(events.distributionFailed.length, 0, 'no post-dispose distribution-failed emit')
})

// ---- HB-698 addendum 14 -----------------------------------------------------------

test('HB-698 add. 14: a decrypt discarded by dispose leaves a record — its redeliveries never escalate', async () => {
	const { signal, port, events, service } = makeService()
	let release
	signal.decryptGate = new Promise((resolve) => { release = resolve })
	port.inject(incomingTextNode(B_JID, 'A14-1'))
	await waitFor(() => signal.decryptPeerIds.length === 1, 'decrypt in flight')
	service.dispose()
	release()
	await settle()
	assert.equal(events.upserts.length, 0, 'the discarded stanza was not committed')
	service.start()
	signal.decryptErrorCode = 'decrypt-failed'
	for (let i = 0; i < 3; i++) {
		port.inject(incomingTextNode(B_JID, 'A14-1'))
	}

	await settle()
	assert.equal(events.decryptFailures.length, 3, 'every redelivery failure is still surfaced')
	assert.equal(events.escalations.length, 0, 'the redeliveries of the discarded message never escalate')
	assert.deepEqual(signal.resetPeerIds, [], 'the healthy session was not reset')
	service.dispose()
})

// ---- HB-746 addendum 1 --------------------------------------------------------------

test('HB-746 add. 1: send() to a broadcast target is refused up front — no frame, no dead letter', async () => {
	const { port, events, service } = makeService()
	for (const target of [BROADCAST, '120363000000000001@broadcast']) {
		const outcome = await outcomeOf(service.send(target, { text: 'halo' }))
		assert.equal(outcome, 'messages/broadcast-unsupported', target)
	}

	assert.equal(port.messages().length, 0, 'no frame left')
	assert.equal(service.deadLetters().length, 0, 'no dead letter recorded')
	assert.equal(events.deadLetter.length, 0, 'no dead-letter event')
	// Controls: an ordinary 1:1 send and a newsletter send still work.
	await service.send(B_JID, { text: 'halo' })
	assert.equal(port.messagesTo(B_JID).length, 1)
	await service.send('120363000000000099@newsletter', { text: 'halo' })
	assert.equal(port.messagesTo('120363000000000099@newsletter').length, 1)
	service.dispose()
})

// ---- HB-790 addendum 4 ---------------------------------------------------------------

test('HB-790 add. 4: the group self-filter recognises self under the linked alternate form', async () => {
	const { signal, port, service } = makeService()
	port.identity.link(A_JID, A_LID)
	await service.send(GROUP, { text: 'grup' }, { groupMembers: [A_LID, B_JID, C_JID], messageId: 'A4-1' })
	assert.deepEqual([...signal.encryptPeerIds].sort(), [`${B_ID}.0`, `${C_ID}.0`], 'distribution went only to the other members')
	assert.equal(port.messagesTo(GROUP).length, 1)
	service.dispose()
})

test('HB-790 add. 4 mirror: creds carrying the LID form still exclude self named by PN', async () => {
	const rig = makeService({ meJid: A_LID })
	rig.port.identity.link(A_JID, A_LID)
	await rig.service.send(GROUP, { text: 'grup' }, { groupMembers: [A_JID, B_JID, C_JID], messageId: 'A4-2' })
	assert.deepEqual([...rig.signal.encryptPeerIds].sort(), [`${B_ID}.0`, `${C_ID}.0`])
	rig.service.dispose()
})

// ---- HB-809 family ---------------------------------------------------------------------

const expectNoDeadLetter = async (run, expectedCode) => {
	const { port, events, service } = makeService()
	const outcome = await outcomeOf(run(service))
	assert.equal(outcome, expectedCode)
	assert.equal(port.messages().length, 0, 'no frame left')
	assert.equal(service.deadLetters().length, 0, 'no dead letter recorded')
	assert.equal(events.deadLetter.length, 0, 'no dead-letter event emitted')
	service.dispose()
}

test('HB-809: malformed content shapes are refused without a dead letter', async () => {
	await expectNoDeadLetter((s) => s.send(B_JID, {}), 'content/invalid-content')
	await expectNoDeadLetter((s) => s.send(B_JID, null), 'content/invalid-content')
	await expectNoDeadLetter((s) => s.send(B_JID, { text: 'x', image: { url: 'https://example.invalid/i.png' } }), 'content/invalid-content')
})

test('HB-809 add. 1: a mistyped alternateAddress is refused without a dead letter', async () => {
	await expectNoDeadLetter((s) => s.send(B_JID, { text: 'x' }, { alternateAddress: 123 }), 'identity/invalid-outbound-input')
	await expectNoDeadLetter((s) => s.send(B_JID, { text: 'x' }, { alternateAddress: {} }), 'identity/invalid-outbound-input')
})

test('HB-809 add. 2: a group send without members is refused without a dead letter', async () => {
	await expectNoDeadLetter((s) => s.send(GROUP, { text: 'x' }), 'messages/group-members-required')
	await expectNoDeadLetter((s) => s.send(GROUP, { text: 'x' }, { groupMembers: [] }), 'messages/group-members-required')
})

test('HB-809 add. 3: value-invalid content is refused without a dead letter', async () => {
	await expectNoDeadLetter((s) => s.send(B_JID, { text: '' }), 'content/invalid-text')
	await expectNoDeadLetter((s) => s.send(B_JID, { interactive: {} }), 'content/invalid-interactive')
})

test('HB-809 add. 4: a wrong-length caller messageSecret is refused without a dead letter', async () => {
	await expectNoDeadLetter((s) => s.send(B_JID, { text: 'x' }, { messageSecret: new Uint8Array(16) }), 'content/invalid-message-secret')
})

test('HB-809 contrast: a genuine delivery failure (transport) still records a dead letter', async () => {
	const { port, events, service } = makeService()
	port.trackedError = new TransportError('send-failed', 'stub: transport down')
	const outcome = await outcomeOf(service.send(B_JID, { text: 'halo' }))
	assert.equal(outcome, 'transport/send-failed')
	assert.equal(service.deadLetters().length, 1, 'the genuine failure is recorded')
	assert.equal(events.deadLetter.length, 1)
	service.dispose()
})

// ---- HB-932 ------------------------------------------------------------------------------

test('HB-932: an invalid 1:1 peer bundle is permanent — one attempt, no dead letter', async () => {
	const { signal, events, service } = makeService()
	signal.noSessionPeers.add(B_ID)
	signal.noSessionPeers.add(`${B_ID}.0`)
	signal.noSessionPeers.add(`${B_ID}.1`)
	const outcome = await outcomeOf(service.send(B_JID, { text: 'halo' }, { peerBundle: { invalidBundle: true } }))
	assert.equal(outcome, 'signal/invalid-bundle')
	// HB-1045: both session candidates refuse before the one bundle attempt.
	assert.equal(signal.encryptPeerIds.length, 2, 'the bundle was not re-processed across the retry budget')
	assert.deepEqual(signal.bundlePeerIds, [], 'the invalid bundle never built a session')
	assert.equal(service.deadLetters().length, 0)
	assert.equal(events.deadLetter.length, 0)
	service.dispose()
})

test('HB-932: an invalid group bundle is permanent — no distribution-loop burn, no dead letter', async () => {
	const { signal, events, service } = makeService()
	signal.noSessionPeers.add(B_ID)
	signal.noSessionPeers.add(`${B_ID}.0`)
	signal.noSessionPeers.add(`${B_ID}.1`)
	const outcome = await outcomeOf(
		service.send(GROUP, { text: 'grup' }, { groupMembers: [B_JID], groupPeerBundles: { [B_ID]: { invalidBundle: true } } })
	)
	assert.equal(outcome, 'signal/invalid-bundle')
	assert.equal(signal.encryptPeerIds.length, 2, 'neither the distribution loop nor the send loop re-processed the bundle')
	assert.equal(service.deadLetters().length, 0)
	assert.equal(events.deadLetter.length, 0)
	service.dispose()
})

// ---- HB-684 addendum 3 ----------------------------------------------------------------------

test('HB-684 add. 3: a retry receipt from ourselves never injects a bundle under our own peer id', async () => {
	const { signal, port, events, service } = makeService()
	port.inject(retryReceiptNode({ from: A_JID, id: 'SELF-1' }, true))
	await settle()
	assert.deepEqual(signal.bundlePeerIds, [], 'no bundle was injected for self')
	assert.equal(events.retryNotFound.length, 0, 'no false retry-not-found for self')
	service.dispose()
})

test('HB-684 add. 3: a retry receipt from our linked LID form is likewise dropped', async () => {
	const { signal, port, events, service } = makeService()
	port.identity.link(A_JID, A_LID)
	port.inject(retryReceiptNode({ from: A_LID, id: 'SELF-2' }, true))
	await settle()
	assert.deepEqual(signal.bundlePeerIds, [])
	assert.equal(events.retryNotFound.length, 0)
	service.dispose()
})

test('HB-684 add. 3 control: a peer\u2019s retry receipt with bundle IS injected and answered', async () => {
	const { signal, port, events, service } = makeService()
	port.inject(retryReceiptNode({ from: B_JID, id: 'PEER-1' }, true))
	await waitFor(() => events.retryNotFound.length === 1, 'peer receipt answered')
	assert.deepEqual(signal.bundlePeerIds, [`${B_ID}.0`], 'the peer bundle was injected under the peer')
	service.dispose()
})

test('HB-684 add. 3 group facet: a group retry receipt naming self as participant is dropped silently', async () => {
	const { port, events, service } = makeService()
	port.inject(retryReceiptNode({ to: GROUP, participant: A_JID, id: 'SELF-G1' }))
	await settle()
	assert.equal(events.retryNotFound.length, 0, 'no false distribution-record-missing for self')
	assert.equal(events.distributionFailed.length, 0)
	service.dispose()
})

// ---- HB-885 addenda 3 + 4 ----------------------------------------------------------------------

test('HB-885 add. 3: direct-form group receipts key the chain on the member, not the group', async () => {
	const { port, events, service } = makeService()
	for (let i = 0; i < 500; i++) {
		port.inject(retryReceiptNode({ to: GROUP, from: B_JID, id: `A3-A-${i}` }))
	}

	port.inject(retryReceiptNode({ to: GROUP, from: C_JID, id: 'A3-B-1' }))
	await waitFor(() => events.retryNotFound.length + events.retryOverflow.length >= 501, 'all receipts settled')
	assert.equal(events.retryOverflow.length, 0, 'the second member\u2019s receipt was not dropped at a shared group cap')
	assert.equal(events.retryNotFound.length, 501, 'every receipt was handled on its member\u2019s own chain')
	service.dispose()
})

test('HB-885 add. 4: one peer under both linked forms shares ONE retry chain', async () => {
	const { port, events, service } = makeService()
	port.identity.link(B_JID, B_LID)
	for (let i = 0; i < 501; i++) {
		port.inject(retryReceiptNode({ from: i % 2 === 0 ? B_JID : B_LID, id: `A4-R-${i}` }))
	}

	await waitFor(() => events.retryNotFound.length + events.retryOverflow.length >= 501, 'all receipts settled')
	assert.equal(events.retryOverflow.length, 1, 'the 501st receipt hit the single shared chain\u2019s cap')
	assert.equal(events.retryNotFound.length, 500, 'exactly one chain\u2019s worth of receipts was handled')
	service.dispose()
})

// ---- HB-627 addendum 3 ---------------------------------------------------------------------------

test('HB-627 add. 3 (service): a replayed-message failure never strikes or escalates', async () => {
	const { signal, port, events, service } = makeService()
	signal.decryptErrorCode = 'replayed-message'
	for (const id of ['RP-1', 'RP-2', 'RP-3']) {
		port.inject(incomingTextNode(B_JID, id))
	}

	await settle()
	assert.equal(events.decryptFailures.length, 3, 'the replays are still surfaced')
	assert.ok(events.decryptFailures.every((e) => e.code === 'signal/replayed-message'))
	assert.equal(events.escalations.length, 0, 'a replay never escalates')
	assert.deepEqual(signal.resetPeerIds, [], 'the healthy session was not reset')
	service.dispose()
})

// Provider-level rig (fix310-a2 style): real engine, paired peers.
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

const codeOfAsync = async (fn) => {
	try {
		await fn()
		return 'NO-THROW'
	} catch (err) {
		return err instanceof SignalError ? err.code : `RAW:${String(err)}`
	}
}

test('HB-627 add. 3 (provider): decrypting the same ratchet message twice classifies the replay, not a failure', async () => {
	const a = new EngineSignalProvider(new InMemorySignalStore())
	const b = new EngineSignalProvider(new InMemorySignalStore())
	await a.processPeerBundle(B_ID, await bundleFor(b))
	await b.processPeerBundle(A_ID, await bundleFor(a, 600))
	const enc = new TextEncoder()
	const pk = await a.encryptForPeer(B_ID, enc.encode('first'))
	await b.decryptFromPeer(A_ID, pk.kind, pk.body)
	const reply = await b.encryptForPeer(A_ID, enc.encode('reply'))
	await a.decryptFromPeer(B_ID, reply.kind, reply.body)
	const msg = await a.encryptForPeer(B_ID, enc.encode('second'))
	assert.equal(msg.kind, 'msg')
	await b.decryptFromPeer(A_ID, msg.kind, msg.body)
	assert.equal(await codeOfAsync(() => b.decryptFromPeer(A_ID, msg.kind, msg.body)), 'signal/replayed-message')
})

test('HB-627 add. 3 (provider): decrypting the same pre-key message twice classifies the replay, not a failure', async () => {
	const a = new EngineSignalProvider(new InMemorySignalStore())
	const b = new EngineSignalProvider(new InMemorySignalStore())
	await a.processPeerBundle(B_ID, await bundleFor(b))
	const enc = new TextEncoder()
	const pk = await a.encryptForPeer(B_ID, enc.encode('first'))
	assert.equal(pk.kind, 'pkmsg')
	await b.decryptFromPeer(A_ID, pk.kind, pk.body)
	assert.equal(await codeOfAsync(() => b.decryptFromPeer(A_ID, pk.kind, pk.body)), 'signal/replayed-message')
})
