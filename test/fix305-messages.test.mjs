// Fix batch 3.0.5 — messages cluster regressions.
//
// Receive classification: HB-609 add.5 (lock-timeout), add.6
// (invalid-peer/group-id), add.7 (no-sender-key / corrupt sender-key
// state), add.8 (identity-failed), HB-736 (distribution processing
// failure recorded as uncommitted), HB-742 (receive queue depth
// cap), HB-684 add.2 (cross-form own echo), HB-684 addendum
// run-1763 (bot-only msmsg echo), HB-698 add.7 (dispose mid-decrypt),
// HB-676 add.2/3 (constructor now/sleep validation, NaN clock).
// Send/relay: HB-549 add.5 (retry lookup under the pre-link form),
// add.6/7 (alternate-form decrypt fallback), add.8 (bundle keyed by
// the raw form), HB-556 add.2 (one lock deadline for all forms),
// add.3 (re-resolution after a failed entry resolution), HB-614
// add.4 (Transport/Session rollback), add.5 (burst charge/refund
// race), add.6 (bundle injection budget), HB-703 add.1 + HB-760
// (readMessages store guard), HB-737 (duplicate messageId), HB-740
// (BroadcastRelay parity), HB-742, HB-743/HB-745 (builder parity),
// HB-746 (newsletter send), HB-762 (groupMembers shape), HB-770
// (readMessages ids shape), HB-778/779/780/781 + S-1848/S-1849
// (null-argument structured errors), HB-676 add.3 (SendQueue NaN
// clock).

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { KernelError, SessionError, SignalError } from '../dist/esm/kernel/errors.js'
import { buildOutgoing, MentionReconciler } from '../dist/esm/services/content.js'
import { ButtonBuilder, ButtonV2Builder, CarouselBuilder } from '../dist/esm/services/message-builder.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { encryptMsmsgBotMessage } from '../dist/esm/services/meta-ai.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'
import { BroadcastRelay, sendLocationButtonCard, sendStickerReaction, sendViewOnceText } from '../dist/esm/services/relay-extras.js'
import { SendQueue } from '../dist/esm/services/send-queue.js'

const A_JID = '628111@s.whatsapp.net'
const B_JID = '628222@s.whatsapp.net'
const B_LID = '100000000000002@lid'
const A_LID = '100000000000001@lid'
const A_ID = '628111'
const B_ID = '628222'
const GROUP = '120363001@g.us'
const instantSleep = async () => {}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const settle = () => sleep(40)
const hex = (bytes) => Buffer.from(bytes).toString('hex')

const waitFor = async (predicate, label) => {
	for (let i = 0; i < 400; i++) {
		if (predicate()) {
			return
		}

		await sleep(5)
	}

	throw new Error(`timed out waiting for ${label}`)
}

class FakePort {
	constructor(signal, meJid) {
		this.signal = signal
		this.identity = new IdentityMap()
		this.sent = []
		this.handlers = new Map()
		this.meJid = meJid
	}

	sendNode(node) {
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
		return () => set.delete(handler)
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

	retryReceipts() {
		return this.receipts().filter((node) => node.attrs?.type === 'retry')
	}
}

class TrackedFakePort extends FakePort {
	constructor(signal, meJid) {
		super(signal, meJid)
		this.trackedError = undefined
	}

	async sendNodeTracked(node) {
		if (this.trackedError !== undefined) {
			throw this.trackedError
		}

		this.sent.push(node)
	}
}

class StubSignal {
	constructor() {
		this.keyId = 100
		this.plaintext = buildOutgoing({ text: 'halo masuk' }).protoBytes
		this.failDecrypt = false
		this.decryptErrorCode = undefined
		this.decryptGroupErrorCode = undefined
		this.decryptFailForPeerIds = new Set()
		this.decryptGroupFailForSenderIds = new Set()
		this.decryptScript = []
		this.decryptGate = undefined
		this.decryptPeerIds = []
		this.decryptGroupSenderIds = []
		this.distributionSenderIds = []
		this.distributionError = undefined
		this.resetPeerIds = []
		this.bundlePeerIds = []
		this.encryptError = undefined
		this.encryptCalls = 0
		this.gateByPeer = new Map()
		this.noSessionUntilBundle = false
	}

	async createGroupSession() {
		return { distributionMessage: new Uint8Array([this.keyId & 0xff, 0xaa, 0x55]), keyId: this.keyId }
	}

	async encryptForGroup(_groupId, plaintext) {
		return plaintext
	}

	async encryptForPeer(peerId, protoBytes) {
		this.encryptCalls += 1
		const gate = this.gateByPeer.get(peerId)
		if (gate !== undefined) {
			this.gateByPeer.delete(peerId)
			await gate
		}

		if (this.noSessionUntilBundle && !this.bundlePeerIds.includes(peerId)) {
			throw new SignalError('encrypt-failed', 'failed to encrypt for peer: No session record')
		}

		if (this.encryptError !== undefined) {
			throw this.encryptError
		}

		return { kind: 'msg', body: protoBytes }
	}

	async processPeerBundle(peerId) {
		this.bundlePeerIds.push(peerId)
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

	async decryptFromGroup(_groupId, senderId, _body) {
		this.decryptGroupSenderIds.push(senderId)
		if (this.decryptGroupErrorCode !== undefined) {
			throw new SignalError(this.decryptGroupErrorCode, 'stub: group load-phase failure')
		}

		if (this.decryptGroupFailForSenderIds.has(senderId)) {
			throw new SignalError('no-sender-key', 'stub: no sender key under this form')
		}

		if (this.failDecrypt) {
			throw new SignalError('decrypt-failed', 'stub: group decrypt failure')
		}

		return this.plaintext
	}

	async decryptFromPeer(peerId, _kind, _body) {
		this.decryptPeerIds.push(peerId)
		if (this.decryptGate !== undefined) {
			await this.decryptGate
		}

		if (this.decryptScript.length > 0) {
			const next = this.decryptScript.shift()
			if (next instanceof Error) {
				throw next
			}

			return next
		}

		if (this.decryptErrorCode !== undefined) {
			throw new SignalError(this.decryptErrorCode, 'stub: classified decrypt failure')
		}

		if (this.decryptFailForPeerIds.has(peerId)) {
			throw new SignalError('decrypt-failed', 'stub: No session record')
		}

		if (this.failDecrypt) {
			throw new SignalError('decrypt-failed', 'stub: decrypt failure')
		}

		return this.plaintext
	}

	async processGroupDistribution(_groupId, senderId, _distribution) {
		this.distributionSenderIds.push(senderId)
		if (this.distributionError !== undefined) {
			throw this.distributionError
		}
	}
}

const collectEvents = (bus) => {
	const events = {
		upserts: [],
		metaAi: [],
		decryptFailures: [],
		escalations: [],
		retryNotFound: [],
		retryUnresolvable: [],
		retryStoreFailed: [],
		readStoreFailed: [],
		receiptFailed: [],
		distributionFailed: [],
		commitFailed: [],
		deadLetter: [],
		receiveOverflow: []
	}
	bus.on('messages.upsert', ({ message }) => events.upserts.push(message))
	bus.on('messages.meta-ai', (e) => events.metaAi.push(e))
	bus.on('messages.decrypt-failure', (e) => events.decryptFailures.push(e))
	bus.on('messages.decrypt-failure-escalation', (e) => events.escalations.push(e))
	bus.on('messages.retry-not-found', (e) => events.retryNotFound.push(e))
	bus.on('messages.retry-unresolvable', (e) => events.retryUnresolvable.push(e))
	bus.on('messages.retry-store-failed', (e) => events.retryStoreFailed.push(e))
	bus.on('messages.read-store-failed', (e) => events.readStoreFailed.push(e))
	bus.on('messages.receipt-failed', (e) => events.receiptFailed.push(e))
	bus.on('messages.distribution-failed', (e) => events.distributionFailed.push(e))
	bus.on('messages.commit-failed', (e) => events.commitFailed.push(e))
	bus.on('messages.dead-letter', (e) => events.deadLetter.push(e))
	bus.on('messages.receive-queue-overflow', (e) => events.receiveOverflow.push(e))
	return events
}

const makeStubService = (options = {}, portClass = FakePort) => {
	const signal = new StubSignal()
	const port = new portClass(signal, A_JID)
	const bus = new TypedBus()
	const events = collectEvents(bus)
	const service = new MessagesService(port, bus, { sleep: instantSleep, ...options })
	service.start()
	return { signal, port, bus, events, service }
}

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

const incomingTextNode = (from, id, extraAttrs = {}) => ({
	tag: 'message',
	attrs: { from, id, type: 'text', ...extraAttrs },
	content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: new Uint8Array([1, 2, 3]) }]
})

const incomingGroupNode = (participant, id) => ({
	tag: 'message',
	attrs: { from: GROUP, participant, id, type: 'text' },
	content: [{ tag: 'enc', attrs: { v: '2', type: 'skmsg' }, content: new Uint8Array([4, 5, 6]) }]
})

// ---- receive classification: HB-609 addenda 5-8 --------------------------------

test('HB-609 add.5: decrypt lock-timeouts never count towards escalation or reset a healthy session', async () => {
	const { signal, port, events, service } = makeStubService()
	signal.decryptErrorCode = 'lock-timeout'
	for (const id of ['T-1', 'T-2', 'T-3']) {
		port.inject(incomingTextNode(B_JID, id))
	}

	await settle()
	assert.equal(events.decryptFailures.length, 3, 'the timeouts are still surfaced')
	assert.ok(events.decryptFailures.every((e) => e.code === 'signal/lock-timeout'))
	assert.equal(events.escalations.length, 0, 'a liveness failure never escalates')
	assert.deepEqual(signal.resetPeerIds, [], 'the healthy session was not reset')
	assert.equal(port.retryReceipts().length, 0)
	service.dispose()
})

test('HB-609 add.6: invalid-peer-id / invalid-group-id validation failures never escalate', async () => {
	const one = makeStubService()
	one.signal.decryptErrorCode = 'invalid-peer-id'
	for (const id of ['V-1', 'V-2', 'V-3']) {
		one.port.inject(incomingTextNode(B_JID, id))
	}

	await settle()
	assert.equal(one.events.decryptFailures.length, 3)
	assert.equal(one.events.escalations.length, 0)
	assert.deepEqual(one.signal.resetPeerIds, [])
	one.service.dispose()

	const two = makeStubService()
	two.signal.decryptGroupErrorCode = 'invalid-group-id'
	for (const id of ['V-4', 'V-5', 'V-6']) {
		two.port.inject(incomingGroupNode(B_JID, id))
	}

	await settle()
	assert.equal(two.events.decryptFailures.length, 3)
	assert.equal(two.events.escalations.length, 0)
	two.service.dispose()
})

// Batch 3.0.25 amendment (HB-609 add. 83): the add. 7
// blanket non-escalation is superseded by persistence
// accounting — a transient load-phase failure still
// never escalates, a persistent one reaches the host
// recovery surface: no-sender-key at the threshold
// multiple (3), corrupt-sender-key-state on its first
// failure. Escalation stays reset-free (no 1:1 strike).
test('HB-609 add.7/add.83: transient group load failures never escalate; persistent ones reach the host surface', async () => {
	{
		const { signal, port, events, service } = makeStubService()
		signal.decryptGroupErrorCode = 'no-sender-key'
		for (const id of ['G-1', 'G-2']) {
			port.inject(incomingGroupNode(B_JID, id))
		}

		await settle()
		assert.equal(events.decryptFailures.length, 2)
		assert.equal(events.escalations.length, 0, 'transient no-sender-key must not escalate')
		port.inject(incomingGroupNode(B_JID, 'G-3'))
		await settle()
		assert.equal(events.decryptFailures.length, 3)
		assert.equal(events.escalations.length, 1, 'the third persistent failure escalates once')
		assert.deepEqual(signal.resetPeerIds, [], 'group escalation never resets a 1:1 session')
		service.dispose()
	}

	{
		const { signal, port, events, service } = makeStubService()
		signal.decryptGroupErrorCode = 'corrupt-sender-key-state'
		port.inject(incomingGroupNode(B_JID, 'G-1'))
		await settle()
		assert.equal(events.decryptFailures.length, 1)
		assert.ok(events.decryptFailures.every((e) => e.code === 'signal/corrupt-sender-key-state'))
		assert.equal(events.escalations.length, 1, 'corruption escalates on its first failure')
		assert.deepEqual(signal.resetPeerIds, [], 'group escalation never resets a 1:1 session')
		service.dispose()
	}
})

test('HB-609 add.8: identity-failed bootstrap failures never escalate or attempt a doomed reset', async () => {
	const { signal, port, events, service } = makeStubService()
	signal.decryptErrorCode = 'identity-failed'
	for (const id of ['I-1', 'I-2', 'I-3']) {
		port.inject(incomingTextNode(B_JID, id))
	}

	await settle()
	assert.equal(events.decryptFailures.length, 3)
	assert.equal(events.escalations.length, 0)
	assert.deepEqual(signal.resetPeerIds, [])
	assert.equal(port.retryReceipts().length, 0)
	service.dispose()
})

// ---- HB-736 ----------------------------------------------------------------------

test('HB-736: a distribution processing failure is recorded uncommitted — its redeliveries never escalate', async () => {
	const { signal, port, events, service } = makeStubService()
	const distributionProto = buildMessageProto({
		senderKeyDistribution: { groupId: GROUP, distribution: new Uint8Array([9, 9, 9]) }
	})
	signal.distributionError = new SignalError('invalid-distribution', 'stub: stale distribution')
	// HB-1045: each redelivery probes the canonical per-device
	// slot and the legacy bare-name slot, so the script carries
	// two consumed-key failures per redelivery.
	signal.decryptScript = [
		distributionProto,
		new SignalError('decrypt-failed', 'stub: key consumed'),
		new SignalError('decrypt-failed', 'stub: key consumed'),
		new SignalError('decrypt-failed', 'stub: key consumed'),
		new SignalError('decrypt-failed', 'stub: key consumed'),
		new SignalError('decrypt-failed', 'stub: key consumed'),
		new SignalError('decrypt-failed', 'stub: key consumed')
	]
	for (let i = 0; i < 4; i++) {
		port.inject(incomingTextNode(B_JID, 'DIST-1'))
	}

	await settle()
	// Batch 3.0.32 amendment (HB-736 addendum 3, fix1653):
	// invalid-distribution is a deterministic verdict — the
	// same bytes can never be accepted — so the first
	// delivery now acks away recorded (one dead letter, one
	// surfaced failure) instead of decline-looping through
	// redeliveries. The never-escalate core of this test is
	// unchanged: no escalation, no session reset.
	assert.equal(events.decryptFailures.length, 1, 'the deterministic processing failure is surfaced once')
	assert.equal(events.escalations.length, 0, 'redeliveries of a never-committed distribution never escalate')
	assert.deepEqual(signal.resetPeerIds, [], 'the healthy 1:1 session was not reset')
	assert.equal(service.deadLetters().length, 1, 'the deterministic refusal dead-letters once')
	assert.equal(port.retryReceipts().length, 0, 'no recovery-receipt loop for an unhealable distribution')
	service.dispose()
})

// ---- HB-549 addenda 5-8 ------------------------------------------------------------

test('HB-549 add.5: a 1:1 retry receipt finds a record stored under the pre-link form', async () => {
	const { port, events, service } = makeStubService()
	await service.send(B_LID, { text: 'pra-tautan' }, { messageId: 'P5-1' })
	assert.equal(port.messagesTo(B_LID).length, 1)
	port.identity.link(B_JID, B_LID)
	port.inject(retryReceiptNode({ from: B_JID, id: 'P5-1' }))
	await waitFor(() => port.messagesTo(B_LID).length === 2, 're-send under the pre-link form')
	await settle()
	assert.equal(events.retryNotFound.filter((e) => e.reason === 'not-in-store').length, 0, 'the pre-link record was not answered not-in-store')
	service.dispose()
})

test('HB-549 add.5: a group retry gate consults both forms of a member recorded pre-link', async () => {
	const { port, events, service } = makeStubService()
	await service.send(GROUP, { text: 'grup' }, { groupMembers: [B_LID] })
	const seeded = port.messagesTo(B_LID).length
	assert.equal(seeded, 1, 'the distribution was delivered under the LID form')
	port.identity.link(B_JID, B_LID)
	port.inject(retryReceiptNode({ to: GROUP, participant: B_JID, id: 'P5-G1' }))
	await waitFor(() => port.messagesTo(B_JID).length === 1, 'distribution re-sent to the PN-form requester')
	assert.equal(events.distributionFailed.length, 0)
	service.dispose()
})

test('HB-549 add.6: a 1:1 decrypt falls back to the pre-link form when the canonical form has no session', async () => {
	const { signal, port, events, service } = makeStubService()
	port.identity.link(B_JID, B_LID)
	signal.decryptFailForPeerIds.add(`${B_ID}.0`)
	port.inject(incomingTextNode(B_LID, 'P6-1'))
	await waitFor(() => events.upserts.length === 1, 'message committed via the alternate-form session')
	assert.deepEqual(signal.decryptPeerIds, [`${B_ID}.0`, 'lid-100000000000002.0'], 'canonical tried first, qualified raw form second (HB-684 add.7 class-qualified slot)')
	assert.equal(events.escalations.length, 0)
	service.dispose()
})

test('HB-549 add.7: a group decrypt falls back to the pre-link sender form on no-sender-key', async () => {
	const { signal, port, events, service } = makeStubService()
	port.identity.link(B_JID, B_LID)
	signal.decryptGroupFailForSenderIds.add(`${B_ID}.0`)
	port.inject(incomingGroupNode(B_LID, 'P7-1'))
	await waitFor(() => events.upserts.length === 1, 'group message committed via the pre-link sender-key state')
	assert.deepEqual(signal.decryptGroupSenderIds, [`${B_ID}.0`, 'lid-100000000000002.0'])
	assert.equal(events.escalations.length, 0)
	service.dispose()
})

test('HB-549 add.8: a group bundle keyed by the RAW member form is found by the canonical lookup', async () => {
	const { signal, port, service } = makeStubService()
	port.identity.link(B_JID, B_LID)
	signal.noSessionUntilBundle = true
	await service.send(GROUP, { text: 'grup' }, { groupMembers: [B_LID], groupPeerBundles: { '100000000000002': { registrationId: 1 } } })
	assert.deepEqual(signal.bundlePeerIds, [`${B_ID}.0`], 'the raw-keyed bundle was consumed for the canonical peer session slot (HB-1045)')
	assert.ok(port.messagesTo(B_LID).length >= 1, 'the distribution left')
	service.dispose()
})

// ---- HB-684 add.2 + bot-only addendum ----------------------------------------------

test('HB-684 add.2: a cross-form own-device echo (our LID, creds carry our PN) never strikes or resets', async () => {
	const { signal, port, events, service } = makeStubService()
	port.identity.link(A_JID, A_LID)
	signal.failDecrypt = true
	for (const id of ['X-1', 'X-2', 'X-3']) {
		port.inject(incomingTextNode(A_LID, id, { recipient: B_JID }))
	}

	await settle()
	assert.equal(events.decryptFailures.length, 0, 'the cross-form echo is recognised as ours before any failure is counted')
	assert.equal(events.escalations.length, 0)
	assert.deepEqual(signal.resetPeerIds, [], 'our own session was not reset')
	assert.equal(port.retryReceipts().length, 0, 'no retry receipt to ourselves')
	service.dispose()
})

test('HB-684 addendum (run-1763): a bot-only msmsg echo gets no receipt to self and no meta-ai announcement', async () => {
	const botSecret = new Uint8Array(32).fill(7)
	const botOnly = (from, id) => ({
		tag: 'message',
		attrs: { from, id, type: 'text' },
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
	const { port, events, service } = makeStubService({ botMessageSecret: () => botSecret })
	port.inject(botOnly(A_JID, 'ECHO-BOT-1'))
	await settle()
	assert.equal(events.metaAi.length, 0, 'our own bot payload is not announced as a peer message')
	assert.equal(port.receipts().filter((n) => n.attrs.id === 'ECHO-BOT-1').length, 0, 'no delivery receipt to our own JID')

	// Control: the same stanza from a peer IS receipted and announced.
	port.inject(botOnly(B_JID, 'PEER-BOT-1'))
	await waitFor(() => events.metaAi.length === 1, 'peer bot payload announced')
	assert.equal(port.receipts().filter((n) => n.attrs.id === 'PEER-BOT-1').length, 1)
	service.dispose()
})

// ---- HB-698 add.7 --------------------------------------------------------------------

test('HB-698 add.7: a stanza whose decrypt settles after dispose is dropped — no commit, receipt or upsert', async () => {
	const { signal, port, events, service } = makeStubService()
	let releaseDecrypt
	signal.decryptGate = new Promise((resolve) => {
		releaseDecrypt = resolve
	})
	port.inject(incomingTextNode(B_JID, 'D-1'))
	await waitFor(() => signal.decryptPeerIds.length === 1, 'decrypt in flight')
	service.dispose()
	releaseDecrypt()
	await settle()
	assert.equal(events.upserts.length, 0, 'nothing was committed after dispose')
	assert.equal(port.receipts().length, 0, 'no receipt left after dispose')
})

test('HB-698 add.7: a decrypt failure landing after dispose produces no event, escalation or reset', async () => {
	const { signal, port, events, service } = makeStubService()
	signal.failDecrypt = true
	let releaseDecrypt
	signal.decryptGate = new Promise((resolve) => {
		releaseDecrypt = resolve
	})
	port.inject(incomingTextNode(B_JID, 'D-2'))
	await waitFor(() => signal.decryptPeerIds.length === 1, 'decrypt in flight')
	service.dispose()
	releaseDecrypt()
	await settle()
	assert.equal(events.decryptFailures.length, 0, 'no failure event from a dead service')
	assert.equal(events.escalations.length, 0)
	assert.deepEqual(signal.resetPeerIds, [])
	assert.equal(port.retryReceipts().length, 0)
})

// ---- HB-742 ----------------------------------------------------------------------------

test('HB-742: one sender receive queue is depth-capped — the excess is dropped observably, not parked', async () => {
	const { signal, port, events, service } = makeStubService()
	let releaseDecrypt
	signal.decryptGate = new Promise((resolve) => {
		releaseDecrypt = resolve
	})
	for (let i = 0; i < 505; i++) {
		port.inject(incomingTextNode(B_JID, `FLOOD-${i}`))
	}

	await settle()
	assert.equal(events.receiveOverflow.length, 5, 'exactly the stanzas past the 500 cap were dropped, observably')
	assert.ok(events.receiveOverflow.every((e) => e.code === 'messages/receive-queue-full'))
	releaseDecrypt()
	await settle()
	service.dispose()
	assert.ok(signal.decryptPeerIds.length <= 500, 'the retained queue never exceeded the cap')
})

// ---- HB-556 add.2 / add.3 --------------------------------------------------------------

test('HB-556 add.2: the multi-form lock WAIT shares one deadline — total wait stays within the bound', async () => {
	const { signal, port, service } = makeStubService({ lockTimeoutMs: 1000 })
	const gate = () => {
		let release
		const promise = new Promise((resolve) => {
			release = resolve
		})
		return { promise, release }
	}
	const lidGate = gate()
	const pnGate = gate()
	signal.gateByPeer.set('100000000000002.0', lidGate.promise)
	signal.gateByPeer.set(`${B_ID}.0`, pnGate.promise)
	const h1 = service.send(B_LID, { text: 'pemegang lid' })
	const h2 = service.send(B_JID, { text: 'pemegang pn' })
	// The PN holder's own hold outlives the bound in this scenario
	// (its gate opens ~1400ms in against a 1000ms bound), so its
	// caller is refused with the documented hold lock-timeout
	// (HB-562 facet) while the send itself commits as an orphan —
	// the ledger probe for this entry hit exactly that and settled
	// the holder instead of awaiting it bare.
	const h2Settled = h2.then(
		() => ({ ok: true, code: undefined }),
		(err) => ({ ok: false, code: err.code })
	)
	await waitFor(() => signal.encryptCalls === 2, 'both pre-link holders hold their locks')
	port.identity.link(B_JID, B_LID)
	const startedAt = Date.now()
	const bOutcome = service.send(B_LID, { text: 'multi-form' }).then(
		() => ({ ok: true }),
		(err) => ({ ok: false, code: err.code, elapsed: Date.now() - startedAt })
	)
	await sleep(600)
	lidGate.release()
	await sleep(800)
	pnGate.release()
	const outcome = await bOutcome
	assert.equal(outcome.ok, false, 'the multi-form send must fail once the shared wait deadline passes')
	assert.equal(outcome.code, 'messages/lock-timeout')
	assert.ok(outcome.elapsed < 1300, `total wait ${outcome.elapsed}ms stayed near the 1000ms bound, not 2x it`)
	await h1
	const h2Outcome = await h2Settled
	assert.equal(h2Outcome.ok, false, 'the PN holder outlived the hold bound, as the scenario sets up')
	assert.equal(h2Outcome.code, 'messages/lock-timeout')
	service.dispose()
})

test('HB-556 add.2: the multi-form lock HOLD is re-armed once every form is held', async () => {
	const { signal, port, service } = makeStubService({ lockTimeoutMs: 800 })
	// The PN holder (pre-link, single form) parks the PN lock; the
	// multi-form send takes the LID form instantly (its hold timer
	// starts then) and waits ~500ms for the PN form. Without the
	// re-arm, the LID hold expires at acquisition+800 while the
	// send is still encrypting; with it, the hold runs a full
	// bound from the moment every form is held (~500) and the
	// send completing at ~950 succeeds.
	let releasePn
	signal.gateByPeer.set(
		`${B_ID}.0`,
		new Promise((resolve) => {
			releasePn = resolve
		})
	)
	const h1 = service.send(B_JID, { text: 'pemegang pn' })
	await waitFor(() => signal.encryptCalls === 1, 'the PN holder holds its lock')
	port.identity.link(B_JID, B_LID)
	let releaseB
	signal.gateByPeer.set(
		'lid-100000000000002.0',
		new Promise((resolve) => {
			releaseB = resolve
		})
	)
	const bOutcome = service.send(B_LID, { text: 'multi-form' }).then(
		() => ({ ok: true }),
		(err) => ({ ok: false, code: err.code })
	)
	await sleep(500)
	releasePn()
	await waitFor(() => signal.encryptCalls === 2, 'the multi-form send acquired both forms and started encrypting')
	await sleep(450)
	releaseB()
	const outcome = await bOutcome
	assert.equal(outcome.ok, true, 'the send held past the first form acquisition + bound still completes under the re-armed hold')
	await h1
	service.dispose()
})

test('HB-556 add.3: a send whose entry resolution failed refuses when re-resolution rewrites it to an unlocked form', async () => {
	const { signal, port, service } = makeStubService()
	let releasePn
	signal.gateByPeer.set(
		`${B_ID}.0`,
		new Promise((resolve) => {
			releasePn = resolve
		})
	)
	let releaseLid
	signal.gateByPeer.set(
		'lid-100000000000002.0',
		new Promise((resolve) => {
			releaseLid = resolve
		})
	)
	const bPrime = service.send(B_JID, { text: 'pra-tautan pn' })
	const c = service.send(B_LID, { text: 'pra-tautan lid' })
	await waitFor(() => signal.encryptCalls === 2, 'both pre-link sends hold their locks')
	const aOutcome = service
		.send(B_LID, { buttons: { contentText: 'pilih', buttons: [{ buttonId: 'b1', displayText: 'Ya' }] } })
		.then(
			() => ({ ok: true }),
			(err) => ({ ok: false, code: err.code })
		)
	await settle()
	port.identity.link(B_JID, B_LID)
	releaseLid()
	const outcome = await aOutcome
	assert.equal(outcome.ok, false)
	assert.equal(outcome.code, 'messages/address-changed', 'the held-resolution send refuses instead of escaping its lock')
	assert.equal(port.messagesTo(B_JID).length, 0, 'the refused send never sent to the PN form it had not locked')
	releasePn()
	await Promise.all([bPrime, c])
	service.dispose()
})

// ---- HB-737 / HB-746 / HB-762 -------------------------------------------------------------

test('HB-737: a caller messageId already committed with different content is refused; identical content stays allowed', async () => {
	const { port, service } = makeStubService()
	await service.send(B_JID, { text: 'first content' }, { messageId: 'DUP-1' })
	await assert.rejects(service.send(B_JID, { text: 'second content' }, { messageId: 'DUP-1' }), (err) => {
		assert.ok(err instanceof KernelError)
		assert.equal(err.code, 'messages/duplicate-message-id')
		return true
	})
	assert.equal(port.messagesTo(B_JID).length, 1, 'the colliding second frame never left')
	const stored = service.messageStore.get(B_JID, 'DUP-1')
	assert.equal(stored.content.text, 'first content', 'the first record was not overwritten')
	await service.send(B_JID, { text: 'first content' }, { messageId: 'DUP-1' })
	assert.equal(port.messagesTo(B_JID).length, 2, 'the identical re-send (the HB-533 retry shape) is still allowed')
	service.dispose()
})

test('HB-746 (superseded by D-1768-A): send() to a newsletter channel succeeds via plaintext — no encrypt, no dead letter', async () => {
	const { signal, port, events, service } = makeStubService()
	const channel = '120363025123456@newsletter'
	const stored = await service.send(channel, { text: 'halo channel' }, { messageId: 'CH-746' })
	assert.equal(signal.encryptCalls, 0, 'no signal encryption was attempted under a ghost channel peer')
	const nodes = port.messagesTo(channel)
	assert.equal(nodes.length, 1, 'exactly one message stanza left for the channel')
	assert.equal(nodes[0].attrs.type, 'text')
	const plain = nodes[0].content.find((child) => child.tag === 'plaintext')
	assert.ok(plain, 'the stanza carries a <plaintext> child')
	assert.deepEqual(plain.content, buildOutgoing({ text: 'halo channel' }).protoBytes, 'the plaintext bytes are the shared generate bytes')
	assert.equal(nodes[0].content.some((child) => child.tag === 'enc'), false, 'no <enc> child on a channel stanza')
	assert.equal(stored.chatId, channel)
	assert.equal(service.messageStore.get(channel, 'CH-746').content.text, 'halo channel', 'the record committed under the channel JID')
	assert.equal(events.deadLetter.length, 0, 'no dead letter was recorded')
	service.dispose()
})

test('HB-762: send() validates groupMembers shape — structured invalid-input, never a raw TypeError or mislabelled dead letter', async () => {
	const { port, events, service } = makeStubService()
	for (const bad of [[123], [null], [''], 'bukan-array']) {
		await assert.rejects(service.send(GROUP, { text: 'grup' }, { groupMembers: bad }), (err) => {
			assert.ok(err instanceof KernelError, `expected a structured error for ${JSON.stringify(bad)}`)
			assert.equal(err.code, 'messages/invalid-input')
			return true
		})
	}

	assert.equal(events.deadLetter.length, 0, 'no dead letter was recorded for a caller input error')
	assert.equal(port.sent.length, 0)
	service.dispose()
})

// ---- HB-703 add.1 + HB-760 + HB-770 ---------------------------------------------------------

test('HB-703 add.1 / HB-760: a throwing MessageStore.get in readMessages skips that id and receipts the rest', async () => {
	const inner = new MemoryMessageStore()
	const store = {
		upsert: (chatId, message) => inner.upsert(chatId, message),
		get: (chatId, id) => {
			if (id === 'BAD-1') {
				throw new Error('simulated locked DB')
			}

			return inner.get(chatId, id)
		}
	}
	const { port, events, service } = makeStubService({ store })
	for (const id of ['BAD-1', 'OK-1', 'OK-2']) {
		inner.upsert(B_JID, { id, chatId: B_JID, from: B_JID, fromMe: false, content: { text: 'x' }, timestamp: 1 })
	}

	const sent = service.readMessages(B_JID, ['BAD-1', 'OK-1', 'OK-2'])
	assert.equal(sent, 2, 'the partial count is returned instead of a throw')
	assert.equal(port.receipts().length, 2, 'ids after the throwing one were still receipted')
	assert.equal(events.readStoreFailed.length, 1)
	assert.equal(events.readStoreFailed[0].id, 'BAD-1')

	const none = service.readMessages(B_JID, ['BAD-1'])
	assert.equal(none, 0, 'a fully failing store returns 0, never throws')
	service.dispose()
})

test('HB-770: readMessages validates the ids shape — null/string/non-string entries refuse structurally', async () => {
	const { service } = makeStubService()
	for (const bad of [null, undefined, 'M1', [123], ['']]) {
		assert.throws(() => service.readMessages(B_JID, bad), (err) => {
			assert.ok(err instanceof KernelError)
			assert.equal(err.code, 'messages/invalid-input')
			return true
		})
	}

	assert.equal(service.readMessages(B_JID, []), 0, 'an empty list stays a valid no-op')
	service.dispose()
})

// ---- HB-614 add.4 / add.5 / add.6 --------------------------------------------------------------

test('HB-614 add.4: a tracked-send TransportError/SessionError refunds the 1:1 retry cap and drops the dead letter', async () => {
	const { port, events, service } = makeStubService({}, TrackedFakePort)
	await service.send(B_JID, { text: 'tersimpan' }, { messageId: 'CAP-4' })
	port.trackedError = new SessionError('transport-closed', 'stub: transport closed')
	for (let i = 0; i < 6; i++) {
		port.inject(retryReceiptNode({ from: B_JID, id: 'CAP-4' }))
	}

	await waitFor(() => events.receiptFailed.length === 6, 'every receipt answered with a receipt failure, none with retry-limit')
	await settle()
	assert.equal(events.retryNotFound.filter((e) => e.reason === 'retry-limit').length, 0, 'the cap was never burned by the outage')
	assert.equal(service.deadLetters().length, 0, 'the false dead letters were dropped')
	service.dispose()
})

test('HB-614 add.4: a tracked-send failure refunds the group retry cap too', async () => {
	const { port, events, service } = makeStubService({}, TrackedFakePort)
	await service.send(GROUP, { text: 'grup' }, { groupMembers: [B_JID] })
	port.trackedError = new SessionError('transport-closed', 'stub: transport closed')
	for (let i = 0; i < 6; i++) {
		port.inject(retryReceiptNode({ to: GROUP, participant: B_JID, id: 'CAP-4G' }))
	}

	await waitFor(() => events.distributionFailed.length === 6, 'every group receipt answered with a distribution failure')
	assert.equal(events.retryNotFound.filter((e) => e.reason === 'retry-limit').length, 0)
	service.dispose()
})

test('HB-614 add.5: a burst of retry receipts cannot burn the cap — charge and refund are serialised', async () => {
	const { signal, port, events, service } = makeStubService()
	await service.send(B_JID, { text: 'tersimpan' }, { messageId: 'CAP-5' })
	signal.encryptError = new SignalError('encrypt-failed', 'failed to encrypt for peer: No session record')
	for (let i = 0; i < 6; i++) {
		port.inject(retryReceiptNode({ from: B_JID, id: 'CAP-5' }))
	}

	await waitFor(() => events.retryUnresolvable.length === 6, 'all six burst receipts answered unresolvable, none retry-limit')
	assert.equal(events.retryNotFound.filter((e) => e.reason === 'retry-limit').length, 0)
	signal.encryptError = undefined
	port.inject(retryReceiptNode({ from: B_JID, id: 'CAP-5' }))
	await waitFor(() => port.messagesTo(B_JID).length === 2, 'the budget is intact once the session recovers: the re-send leaves')
	service.dispose()
})

test('HB-614 add.6: bundle injection from retry receipts carries its own per-peer budget (1:1)', async () => {
	const { signal, port, events, service } = makeStubService()
	for (let i = 0; i < 8; i++) {
		port.inject(retryReceiptNode({ from: B_JID, id: 'UNKNOWN-1' }, true))
	}

	await waitFor(() => events.retryNotFound.length === 8, 'every receipt answered')
	assert.equal(signal.bundlePeerIds.length, 5, 'injections stopped at the budget, not at the eighth receipt')
	service.dispose()
})

test('HB-614 add.6: bundle injection from GROUP retry receipts is budgeted even before the membership gate', async () => {
	const { signal, port, service } = makeStubService()
	for (let i = 0; i < 7; i++) {
		port.inject(retryReceiptNode({ to: GROUP, participant: '628999@s.whatsapp.net', id: 'STRANGER-1' }, true))
	}

	await settle()
	assert.ok(signal.bundlePeerIds.length <= 5, `a non-member forced at most the budgeted injections, got ${signal.bundlePeerIds.length}`)
	assert.equal(port.messages().length, 0, 'no frame ever left for the non-member')
	service.dispose()
})

// ---- HB-740 / HB-743 / HB-745: generate<->relay parity -----------------------------------

/** A sender that rebuilds exactly like sendOnce does (shims on, caller options honoured). */
const makeSendOnceLikeSender = (identity) => {
	const reconciler = new MentionReconciler({ identity })
	const sent = []
	return {
		sent,
		send: async (jid, content, options = {}) => {
			sent.push(
				buildOutgoing(content, {
					...(options.messageSecret !== undefined ? { messageSecret: options.messageSecret } : {}),
					legacyInteractive: options.legacyInteractive === true,
					mentionReconciler: reconciler,
					chatJid: jid,
					...(options.mentionFormat !== undefined ? { mentionFormat: options.mentionFormat } : {})
				})
			)
			return { ok: true }
		}
	}
}

test('HB-740: BroadcastRelay returns the bytes actually sent for mention-carrying content', async () => {
	const identity = new IdentityMap()
	identity.link(B_JID, B_LID)
	const sender = makeSendOnceLikeSender(identity)
	const relay = new BroadcastRelay(sender)
	const result = await relay.relay(['111@broadcast', '222@broadcast'], {
		extendedText: { text: 'Halo @100000000000002', mentions: [B_LID] }
	})
	assert.equal(result.delivered.length, 2)
	for (const sentBuild of sender.sent) {
		assert.equal(hex(sentBuild.protoBytes), hex(result.protoBytes), 'each per-JID send delivered the returned build')
	}

	// Second site: the location button card's cardBytes are the sent bytes too.
	const cardSender = makeSendOnceLikeSender(identity)
	const card = await sendLocationButtonCard(cardSender, B_JID, {
		latitude: -6.2,
		longitude: 106.8,
		name: 'Halo @100000000000002',
		bodyText: 'Lihat @100000000000002',
		buttonId: 'loc-1'
	})
	assert.equal(hex(cardSender.sent[1].protoBytes), hex(card.cardBytes), 'the card send delivered the returned cardBytes')
})

test('HB-743: ButtonV2Builder build() bytes are the bytes send() delivers (no legacy->native rewrite)', async () => {
	const identity = new IdentityMap()
	const sender = makeSendOnceLikeSender(identity)
	const v2 = new ButtonV2Builder(sender)
	v2.setBody('Pilih satu.')
	v2.addButton('OK', 'ok-1')
	v2.addButton('Batal', 'ok-2')
	const built = v2.build()
	await v2.send(B_JID)
	assert.equal(hex(sender.sent[0].protoBytes), hex(built.protoBytes), 'the delivered proto is the built proto, shape included')
})

test('HB-745: ButtonBuilder/CarouselBuilder build() bytes survive send() when card text carries @digits', async () => {
	const identity = new IdentityMap()
	identity.link(B_JID, '111222333444555@lid')
	const sender = makeSendOnceLikeSender(identity)
	const button = new ButtonBuilder(sender)
	button.setBody('Halo @111222333444555')
	button.addReply('Ya', 'y1')
	const builtButton = button.build()
	await button.send(B_JID)
	assert.equal(hex(sender.sent[0].protoBytes), hex(builtButton.protoBytes), 'Button: no mention rewrite behind the builder')

	const cardBuilder = new ButtonBuilder()
	cardBuilder.setImage('https://example.com/card.jpg')
	cardBuilder.setBody('Kartu @111222333444555')
	cardBuilder.addReply('Buka', 'k1')
	const carouselSender = makeSendOnceLikeSender(identity)
	const carousel = new CarouselBuilder(carouselSender)
	carousel.setBody('Lihat @111222333444555')
	carousel.addCard([cardBuilder.toCard()])
	const builtCarousel = carousel.build()
	await carousel.send(B_JID)
	assert.equal(hex(carouselSender.sent[0].protoBytes), hex(builtCarousel.protoBytes), 'Carousel: no mention rewrite behind the builder')
})

// ---- null-argument structured errors: HB-778/779/780/781 + S-1848/S-1849 ---------------------

test('HB-778: MessagesService with a null port refuses at construction with a structured error', async () => {
	const bus = new TypedBus()
	assert.throws(() => new MessagesService(null, bus), (err) => {
		assert.ok(err instanceof KernelError)
		assert.equal(err.code, 'messages/invalid-input')
		return true
	})
})

test('HB-779: MessagesService with null options refuses at construction with a structured error', async () => {
	const { port, bus, service } = makeStubService()
	assert.throws(() => new MessagesService(port, bus, null), (err) => {
		assert.ok(err instanceof KernelError)
		assert.equal(err.code, 'messages/invalid-input')
		return true
	})
	service.dispose()
})

test('S-1848 (survey fix): MessagesService with a null bus refuses at construction, not with a TypeError in start()', async () => {
	const { port, service } = makeStubService()
	assert.throws(() => new MessagesService(port, null), (err) => {
		assert.ok(err instanceof KernelError)
		assert.equal(err.code, 'messages/invalid-input')
		return true
	})
	service.dispose()
})

test('HB-780: send() with null opts refuses with messages/invalid-input', async () => {
	const { service } = makeStubService()
	await assert.rejects(service.send(B_JID, { text: 'hi' }, null), (err) => {
		assert.ok(err instanceof KernelError)
		assert.equal(err.code, 'messages/invalid-input')
		return true
	})
	service.dispose()
})

test('HB-781: sendViewOnceText with a null sender rejects with a structured service error', async () => {
	await assert.rejects(sendViewOnceText(null, B_JID, 'hi'), (err) => {
		assert.ok(err instanceof KernelError)
		assert.equal(err.code, 'service/view-once-no-sender')
		return true
	})
	const delivered = []
	const built = await sendViewOnceText(
		async (jid, bytes) => {
			delivered.push([jid, bytes])
		},
		B_JID,
		'hi'
	)
	assert.equal(delivered.length, 1, 'the control sender still delivers')
	assert.ok(built.protoBytes instanceof Uint8Array)
})

test('S-1849 (survey fix): sendStickerReaction / sendLocationButtonCard with a null sender reject structurally', async () => {
	await assert.rejects(
		sendStickerReaction(null, B_JID, { chatId: B_JID, id: 'M1', fromMe: false }, '👍'),
		(err) => {
			assert.ok(err instanceof KernelError)
			assert.equal(err.code, 'service/sticker-reaction-no-sender')
			return true
		}
	)
	await assert.rejects(
		sendLocationButtonCard(null, B_JID, {
			location: { latitude: -6.2, longitude: 106.8 },
			bodyText: 'di sini',
			buttonId: 'loc-1'
		}),
		(err) => {
			assert.ok(err instanceof KernelError)
			assert.equal(err.code, 'service/location-card-no-sender')
			return true
		}
	)
})

// ---- HB-676 add.2 / add.3 -----------------------------------------------------------------------

test('HB-676 add.2: MessagesService validates injected now/sleep at construction', async () => {
	const { port, bus, service } = makeStubService()
	for (const badOptions of [{ now: 'bukan-fungsi' }, { sleep: 42 }]) {
		assert.throws(() => new MessagesService(port, bus, badOptions), (err) => {
			assert.ok(err instanceof KernelError)
			assert.equal(err.code, 'messages/invalid-input')
			return true
		})
	}

	service.dispose()
})

test('HB-676 add.3: a NaN-returning clock never reaches the wire or the store (MessagesService)', async () => {
	const { port, service } = makeStubService({ now: () => Number.NaN })
	const stored = await service.send(B_JID, { text: 'stempel' }, { messageId: 'NAN-1' })
	assert.ok(Number.isFinite(stored.timestamp), 'the stored timestamp is finite')
	service.messageStore.upsert(B_JID, { id: 'NAN-2', chatId: B_JID, from: B_JID, fromMe: false, content: { text: 'x' }, timestamp: 1 })
	const sent = service.readMessages(B_JID, ['NAN-2'])
	assert.equal(sent, 1)
	const receipt = port.receipts().find((n) => n.attrs.id === 'NAN-2')
	assert.match(receipt.attrs.t, /^[0-9]+$/, 'the read receipt t is numeric, never NaN')
	service.dispose()
})

test('HB-676 add.3: a NaN-returning clock does not wedge SendQueue.waitForSlot', async () => {
	const queue = new SendQueue(async () => ({ ok: true }), { now: () => Number.NaN, minDelayMs: 25, perChatDelayMs: 25 })
	const both = Promise.all([queue.send(B_JID, { text: 'satu' }), queue.send(B_JID, { text: 'dua' })])
	const outcome = await Promise.race([both.then(() => 'settled'), sleep(600).then(() => 'timeout')])
	assert.equal(outcome, 'settled', 'both sends settle despite the NaN clock')
	const idle = await Promise.race([queue.idle().then(() => 'idle'), sleep(300).then(() => 'timeout')])
	assert.equal(idle, 'idle')
	queue.dispose()
})
