// fix307-a-retry.test.mjs — Batch A regression tests (retry receipts):
// HB-810 (the 1:1 re-send cap is charged only for answerable receipts),
// HB-811 (a group retry receipt with no distribution record is
// answered observably), HB-614 add. 7 (successful recoveries refund
// the bundle budget; exhaustion is announced once), HB-614 add. 8
// (receipts the handler itself rejects do not consume the budget;
// an answerable receipt is never refused by a spent budget),
// HB-614 add. 9 (a rolled-back dead letter retracts its event),
// HB-614 add. 11 (a backoff failure during a receipt re-send is a
// pre-send failure: cap restored, no dead letter left behind).
//
// Harness follows the fix303/fix305 stub style: TypedBus, a stub
// signal engine over a FakePort, deterministic + offline.
import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { KernelError, SignalError, TransportError } from '../dist/esm/kernel/errors.js'
import { buildOutgoing } from '../dist/esm/services/content.js'
import { MessagesService } from '../dist/esm/services/messages.js'

const SELF = '628111@s.whatsapp.net'
const B_JID = '628222@s.whatsapp.net'
const GROUP = '120363000001@g.us'

const instantSleep = () => Promise.resolve()
const settle = (ms = 60) => new Promise((resolve) => setTimeout(resolve, ms))

const waitFor = async (predicate, label) => {
	for (let attempt = 0; attempt < 600; attempt++) {
		if (predicate()) {
			return
		}

		await new Promise((resolve) => setTimeout(resolve, 5))
	}

	throw new Error(`timed out waiting for ${label}`)
}

class StubSignal {
	constructor() {
		this.bundlePeerIds = []
		this.bundleError = undefined
		this.resetPeerIds = []
		this.groupDecrypt = undefined
	}

	resetPeer(peerId) {
		this.resetPeerIds.push(peerId)
	}

	async encryptForPeer(peerId, plaintext) {
		// HB-1011: encrypt results are validated as { kind, body };
		// the stub's old { type } shape is malformed now.
		return { kind: 'pkmsg', body: plaintext }
	}

	async decryptFromPeer() {
		return buildOutgoing({ text: 'balasan' }).protoBytes
	}

	async processPeerBundle(peerId) {
		if (this.bundleError !== undefined) {
			throw this.bundleError
		}

		this.bundlePeerIds.push(peerId)
	}

	async ownPreKeyBundle() {
		return { registrationId: 1, identityKey: new Uint8Array([1]), signedPreKey: { keyId: 1, publicKey: new Uint8Array([2]), signature: new Uint8Array([3]) }, preKey: { keyId: 1, publicKey: new Uint8Array([4]) } }
	}

	async createGroupSession() {
		return { distributionMessage: new Uint8Array([1, 0xaa, 0x55]), keyId: 1 }
	}

	async processGroupDistribution() {}

	async encryptForGroup(groupId, plaintext) {
		return plaintext
	}

	async decryptFromGroup(groupId, senderId, body) {
		if (this.groupDecrypt !== undefined) {
			return this.groupDecrypt(groupId, senderId, body)
		}

		return buildOutgoing({ text: 'grup' }).protoBytes
	}

	// HB-789 add. 3: the constructor now requires the full
	// receive surface too, not only the send surface; the stub
	// is completed so construction reaches the behaviour under
	// test. Assertions are unchanged.
	async identityKeyPair() {
		const out = new Uint8Array(33)
		out[0] = 5
		out.fill(12, 1)
		return { publicKey: out, privateKey: new Uint8Array(32).fill(13) }
	}

	async registrationId() {
		return 4242
	}
}

class FakePort {
	constructor(signal, meJid) {
		this.signal = signal
		this.identity = new IdentityMap()
		this.meJid = meJid
		this.sent = []
		this.handlers = new Map()
		this.trackedError = undefined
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

	inject(node) {
		for (const handler of [...(this.handlers.get(node.tag) ?? [])]) {
			handler(node)
		}
	}

	async sendNode(node) {
		this.sent.push(node)
	}

	async sendNodeTracked(node) {
		if (this.trackedError !== undefined) {
			throw this.trackedError
		}

		this.sent.push(node)
	}

	messagesTo(jid) {
		return this.sent.filter((node) => node.tag === 'message' && node.attrs.to === jid)
	}
}

const makeStubService = (options = {}) => {
	const signal = new StubSignal()
	const port = new FakePort(signal, SELF)
	const bus = new TypedBus()
	const events = {
		retryNotFound: [],
		deadLetters: [],
		deadLetterRetracted: [],
		receiptFailed: [],
		budgetExhausted: [],
		upserts: [],
		decryptFailures: []
	}
	bus.on('messages.retry-not-found', (event) => events.retryNotFound.push(event))
	bus.on('messages.dead-letter', (event) => events.deadLetters.push(event))
	bus.on('messages.dead-letter-retracted', (event) => events.deadLetterRetracted.push(event))
	bus.on('messages.receipt-failed', (event) => events.receiptFailed.push(event))
	bus.on('messages.retry-bundle-budget-exhausted', (event) => events.budgetExhausted.push(event))
	bus.on('messages.upsert', ({ message }) => events.upserts.push(message))
	bus.on('messages.decrypt-failure', (event) => events.decryptFailures.push(event))
	const service = new MessagesService(port, bus, { sleep: instantSleep, ...options })
	service.start()
	return { signal, port, bus, events, service }
}

// The bundle a retry receipt carries when the peer's session is
// gone — the exact shape the fix305 rig uses: a top-level
// <registration> sibling of <keys> (type, identity, signed pre-key,
// one pre-key).
const beBytes = (value, length) => {
	const bytes = Buffer.alloc(length)
	bytes.writeUIntBE(value, 0, length)
	return new Uint8Array(bytes)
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

const retryReceiptNode = ({ from = B_JID, to = undefined, participant = undefined, id = 'R-1' } = {}, withBundle = false) => ({
	tag: 'receipt',
	attrs: { from, ...(to !== undefined ? { to } : {}), ...(participant !== undefined ? { participant } : {}), id, type: 'retry' },
	content: withBundle ? retryBundleChildren() : undefined
})

const bundleCountFor = (signal, peerId) => signal.bundlePeerIds.filter((id) => id === peerId).length

// ---- HB-810: unanswerable receipts never burn the re-send cap ----------------

test('HB-810: receipts for unknown ids are answered not-in-store and never charge the cap', async () => {
	const { port, events, service } = makeStubService()
	for (let i = 0; i < 6; i++) {
		port.inject(retryReceiptNode({ id: 'GHOST' }))
	}

	await waitFor(() => events.retryNotFound.length === 6, 'all six ghost receipts answered')
	assert.ok(events.retryNotFound.every((event) => event.reason === 'not-in-store'), 'every ghost receipt is not-in-store, none is retry-limit')

	// A real send that later reuses the id still gets its re-send.
	await service.send(B_JID, { text: 'asli' }, { messageId: 'GHOST' })
	const framesBefore = port.messagesTo(B_JID).length
	port.inject(retryReceiptNode({ id: 'GHOST' }))
	await waitFor(() => port.messagesTo(B_JID).length === framesBefore + 1, 'the reused id is re-sent')
	assert.equal(events.retryNotFound.filter((event) => event.reason === 'retry-limit').length, 0)
	service.dispose()
})

// ---- HB-811: group retry receipt without a distribution record ---------------

test('HB-811: a group retry receipt with no distribution record is answered, not dropped in silence', async () => {
	const { port, events, service } = makeStubService()
	port.inject(retryReceiptNode({ to: GROUP, participant: B_JID, id: 'G-MISSING' }))
	await waitFor(() => events.retryNotFound.length === 1, 'the missing-record answer is emitted')
	assert.equal(events.retryNotFound[0].reason, 'distribution-record-missing')
	assert.equal(events.retryNotFound[0].chatId, GROUP)
	assert.equal(port.sent.length, 0, 'no frame is sent for a record that does not exist')

	// Control: after a real group send the member receipt re-sends.
	await service.send(GROUP, { text: 'grup' }, { groupMembers: [B_JID] })
	const framesBefore = port.messagesTo(B_JID).length
	port.inject(retryReceiptNode({ to: GROUP, participant: B_JID, id: 'G-OK' }))
	await waitFor(() => port.messagesTo(B_JID).length === framesBefore + 1, 'the recorded member is re-sent the distribution')
	assert.equal(events.retryNotFound.length, 1, 'no missing-record answer for a recorded member')
	service.dispose()
})

// ---- HB-614 add. 7: successful recoveries refund the budget ------------------

test('HB-614 add. 7: bundle injections behind successful re-sends are refunded — the budget never runs dry', async () => {
	const { signal, port, events, service } = makeStubService()
	// One stored message per receipt: the budget is per-PEER while
	// the re-send cap is per-MESSAGE, so six recoveries for six
	// messages from one peer is the shape that drains an unrefunded
	// budget.
	for (let i = 0; i < 6; i++) {
		const sent = await service.send(B_JID, { text: `tersimpan ${i}` })
		port.inject(retryReceiptNode({ id: sent.id }, true))
		await waitFor(() => bundleCountFor(signal, '628222.0') === i + 1, `injection ${i + 1} happened`)
	}

	assert.equal(bundleCountFor(signal, '628222.0'), 6, 'all six recoveries injected — past the cap of 5 — because each success returned its unit')
	assert.equal(events.budgetExhausted.length, 0, 'exhaustion is never announced for successful recoveries')
	service.dispose()
})

test('HB-614 add. 7: exhausting the budget on unanswerable receipts is announced exactly once per episode', async () => {
	const { signal, port, events, service } = makeStubService()
	for (let i = 0; i < 7; i++) {
		port.inject(retryReceiptNode({ id: `UNKNOWN-${i}` }, true))
	}

	await waitFor(() => events.retryNotFound.length === 7, 'all seven receipts answered')
	assert.equal(bundleCountFor(signal, '628222.0'), 5, 'injections stop at the budget of 5')
	assert.equal(events.budgetExhausted.length, 1, 'the exhaustion is announced once, not once per refused receipt')
	assert.equal(events.budgetExhausted[0].peerId, '628222')
	service.dispose()
})

// ---- HB-614 add. 8: handler-rejected receipts do not consume the budget ------

test('HB-614 add. 8: a group receipt the membership gate rejects spends no injection', async () => {
	const { signal, port, events, service } = makeStubService()
	port.inject(retryReceiptNode({ to: GROUP, participant: B_JID, id: 'G-STRANGER' }, true))
	await waitFor(() => events.retryNotFound.length === 1, 'the gate answer is emitted')
	assert.equal(events.retryNotFound[0].reason, 'distribution-record-missing')
	assert.equal(bundleCountFor(signal, '628222.0'), 0, 'the gate runs before injection — a rejected receipt injects nothing')
	service.dispose()
})

test('HB-614 add. 8: an answerable receipt injects even when junk receipts drained the budget', async () => {
	const { signal, port, service } = makeStubService()
	for (let i = 0; i < 5; i++) {
		port.inject(retryReceiptNode({ id: `JUNK-${i}` }, true))
	}

	await waitFor(() => bundleCountFor(signal, '628222.0') === 5, 'the junk receipts drained the budget')

	const sent = await service.send(B_JID, { text: 'penting' })
	const framesBefore = port.messagesTo(B_JID).length
	port.inject(retryReceiptNode({ id: sent.id }, true))
	await waitFor(() => port.messagesTo(B_JID).length === framesBefore + 1, 'the stored message is re-sent')
	assert.equal(bundleCountFor(signal, '628222.0'), 6, 'the legitimate recovery injected its bundle despite the spent budget')
	service.dispose()
})

test('HB-614 add. 8 (group): a recorded member injects even when the budget is spent', async () => {
	const { signal, port, service } = makeStubService()
	for (let i = 0; i < 5; i++) {
		port.inject(retryReceiptNode({ id: `JUNK-${i}` }, true))
	}

	await waitFor(() => bundleCountFor(signal, '628222.0') === 5, 'the budget is drained')

	await service.send(GROUP, { text: 'grup' }, { groupMembers: [B_JID] })
	const framesBefore = port.messagesTo(B_JID).length
	port.inject(retryReceiptNode({ to: GROUP, participant: B_JID, id: 'G-BUNDLE' }, true))
	await waitFor(() => port.messagesTo(B_JID).length === framesBefore + 1, 'the distribution is re-sent')
	assert.equal(bundleCountFor(signal, '628222.0'), 6, 'the member recovery injected despite the spent budget')
	service.dispose()
})

// ---- HB-614 add. 9: a rolled-back dead letter retracts its event -------------

test('HB-614 add. 9: when a receipt re-send dead letter is rolled back, the dead-letter event is retracted', async () => {
	const { port, events, service } = makeStubService()
	const sent = await service.send(B_JID, { text: 'tersimpan' })
	port.trackedError = new TransportError('transport/send-failed', 'wire down')
	port.inject(retryReceiptNode({ id: sent.id }))
	await waitFor(() => events.receiptFailed.length === 1, 'the re-send failure is reported')

	assert.equal(service.deadLetters().length, 0, 'the rollback removed the entry')
	assert.equal(events.deadLetters.length, 1, 'the dead-letter event did fire during the attempts')
	assert.equal(events.deadLetterRetracted.length, 1, 'and it was retracted when the rollback removed the entry')
	assert.equal(events.deadLetterRetracted[0].entry.chatId, B_JID)
	service.dispose()
})

// ---- HB-614 add. 11: backoff failure during a re-send is pre-send ------------

test('HB-614 add. 11: a backoff failure during a receipt re-send restores the cap and leaves no dead letter', async () => {
	let sleepThrows = false
	const sleep = () => (sleepThrows ? Promise.reject(new Error('timer broken')) : Promise.resolve())
	const { port, events, service } = makeStubService({ sleep })
	const sent = await service.send(B_JID, { text: 'tersimpan' })

	port.trackedError = new TransportError('transport/send-failed', 'wire down')
	sleepThrows = true
	for (let i = 0; i < 5; i++) {
		port.inject(retryReceiptNode({ id: sent.id }))
		await waitFor(() => events.receiptFailed.length === i + 1, `backoff failure ${i + 1} reported`)
		assert.equal(events.receiptFailed[i].code, 'messages/backoff-failed')
	}

	assert.equal(service.deadLetters().length, 0, 'no backoff failure leaves a dead letter behind')
	assert.equal(events.retryNotFound.filter((event) => event.reason === 'retry-limit').length, 0, 'the cap was restored after every failure')

	port.trackedError = undefined
	sleepThrows = false
	const framesBefore = port.messagesTo(B_JID).length
	port.inject(retryReceiptNode({ id: sent.id }))
	await waitFor(() => port.messagesTo(B_JID).length === framesBefore + 1, 'the sixth receipt still re-sends — the cap was never burned')
	service.dispose()
})

// ---- HB-549 add. 9: group alternate-form fallback covers decrypt-failed ------

test('HB-549 add. 9: a group stanza that fails under the canonical sender form is retried under the raw form', async () => {
	const { signal, port, events, service } = makeStubService()
	const lidJid = '777001@lid'
	signal.groupDecrypt = (groupId, senderId) => {
		if (senderId === '628222') {
			throw new SignalError('decrypt-failed', 'sender-key state lives under the raw form')
		}

		return buildOutgoing({ text: 'dari bentuk mentah' }).protoBytes
	}

	port.inject({
		tag: 'message',
		attrs: { from: GROUP, participant: lidJid, participant_alt: B_JID, id: 'G-ROTATED', type: 'text' },
		content: [{ tag: 'enc', attrs: { v: '2', type: 'skmsg' }, content: new Uint8Array([5, 5, 5]) }]
	})
	await waitFor(() => events.upserts.length === 1, 'the message committed via the raw-form fallback')
	assert.equal(events.upserts[0].content.text, 'dari bentuk mentah')
	assert.equal(events.decryptFailures.length, 0, 'no failure strike was recorded for a message that decrypted')
	assert.deepEqual(signal.resetPeerIds, [], 'no session reset was triggered')
	service.dispose()
})
