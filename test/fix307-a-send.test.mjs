// fix307-a-send.test.mjs — Batch A regression tests (send-side):
// HB-809 (+ add. 1, add. 2): caller-input rejections that are known
// BEFORE any frame can leave must not be recorded as dead letters
// (pre-frame input is not delivery debt). HB-556 add. 4: the send
// lock covers the device-stripped bare form, so a device-form send
// and a bare-form send to the same peer serialise. HB-698 add. 10:
// readMessages() refuses after dispose instead of sending receipts.
//
// Harness follows the fix303/fix306 stub style: TypedBus, a stub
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
const B_DEVICE = '628222:5@s.whatsapp.net'
const GROUP = '120363000001@g.us'

const instantSleep = () => Promise.resolve()
const settle = (ms = 80) => new Promise((resolve) => setTimeout(resolve, ms))

const waitFor = async (predicate, label) => {
	for (let attempt = 0; attempt < 400; attempt++) {
		if (predicate()) {
			return
		}

		await new Promise((resolve) => setTimeout(resolve, 5))
	}

	throw new Error(`timed out waiting for ${label}`)
}

class StubSignal {
	constructor() {
		this.encryptCalls = []
		this.encryptGate = undefined
		this.encryptError = undefined
		this.sessionMissing = false
		this.bundlePeerIds = []
		this.resetPeerIds = []
	}

	resetPeer(peerId) {
		this.resetPeerIds.push(peerId)
	}

	async encryptForPeer(peerId, plaintext) {
		this.encryptCalls.push(peerId)
		if (this.encryptGate !== undefined) {
			await this.encryptGate
		}

		if (this.encryptError !== undefined) {
			throw this.encryptError
		}

		if (this.sessionMissing) {
			throw new SignalError('no-session', `no session for ${peerId}`)
		}

		// HB-1011: encrypt results are validated as { kind, body };
		// the stub's old { type } shape is malformed now.
		return { kind: 'pkmsg', body: plaintext }
	}

	async decryptFromPeer() {
		return buildOutgoing({ text: 'balasan' }).protoBytes
	}

	async processPeerBundle(peerId) {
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

	async decryptFromGroup() {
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

	receipts() {
		return this.sent.filter((node) => node.tag === 'receipt')
	}
}

const makeStubService = () => {
	const signal = new StubSignal()
	const port = new FakePort(signal, SELF)
	const bus = new TypedBus()
	const events = { deadLetters: [], deadLetterRetracted: [], upserts: [] }
	bus.on('messages.dead-letter', (event) => events.deadLetters.push(event))
	bus.on('messages.dead-letter-retracted', (event) => events.deadLetterRetracted.push(event))
	bus.on('messages.upsert', ({ message }) => events.upserts.push(message))
	const service = new MessagesService(port, bus, { sleep: instantSleep })
	service.start()
	return { signal, port, bus, events, service }
}

const incomingTextNode = (from, id, attrs = {}) => ({
	tag: 'message',
	attrs: { from, id, type: 'text', ...attrs },
	content: [{ tag: 'enc', attrs: { v: '2', type: from.endsWith('@g.us') ? 'skmsg' : 'pkmsg' }, content: new Uint8Array([1, 2, 3]) }]
})

// ---- HB-809: malformed content is caller input, not delivery debt ----------

test('HB-809: malformed content is rejected up front and never dead-lettered', async () => {
	const { port, events, service } = makeStubService()
	for (const content of [{}, null, { text: 'halo', image: { bytes: new Uint8Array([1]) } }]) {
		await assert.rejects(
			service.send(B_JID, content),
			(err) => err instanceof KernelError && err.code === 'content/invalid-content',
			`malformed content ${JSON.stringify(content)} must reject with content/invalid-content`
		)
	}

	assert.equal(service.deadLetters().length, 0, 'no dead letter is recorded for caller input')
	assert.equal(events.deadLetters.length, 0, 'no dead-letter event fires for caller input')
	assert.equal(port.sent.length, 0, 'no frame leaves for caller input')

	// Control: a well-formed send still works and dead-letters nothing.
	const sent = await service.send(B_JID, { text: 'kontrol' })
	assert.equal(typeof sent.id, 'string')
	assert.equal(port.messagesTo(B_JID).length, 1)
	assert.equal(service.deadLetters().length, 0)
	service.dispose()
})

test('HB-809 boundary (superseded by add. 3 in 3.0.10): a value-level content failure no longer dead-letters', async () => {
	// This test originally pinned {text: ''} as a dead letter ("a
	// failure inside the send machinery remains delivery debt").
	// HB-809 addendum 3 (run-2218) proved that boundary wrong: the
	// build runs BEFORE any frame exists, so a value-level content
	// refusal is caller input, not delivery debt — the exclusion
	// now covers content/* wherever in sendWithRetry it surfaces.
	// The surviving boundary is the genuine delivery failure
	// (no-session / transport), pinned by the next test.
	const { events, service } = makeStubService()
	await assert.rejects(
		service.send(B_JID, { text: '' }),
		(err) => err instanceof KernelError && err.code.startsWith('content/')
	)
	assert.equal(service.deadLetters().length, 0, 'a pre-frame content refusal is caller input, not delivery debt')
	assert.equal(events.deadLetters.length, 0)
	service.dispose()
})

// ---- HB-809 add. 1: mistyped alternateAddress -------------------------------

test('HB-809 add. 1: a mistyped alternateAddress rejects with identity/* and never dead-letters', async () => {
	const { port, events, service } = makeStubService()
	for (const alternateAddress of [123, {}, true]) {
		await assert.rejects(
			service.send(B_JID, { text: 'halo' }, { alternateAddress }),
			(err) => err instanceof KernelError && err.code === 'identity/invalid-outbound-input',
			`alternateAddress ${JSON.stringify(alternateAddress)} must reject with identity/invalid-outbound-input`
		)
	}

	assert.equal(service.deadLetters().length, 0)
	assert.equal(events.deadLetters.length, 0)
	assert.equal(port.sent.length, 0)

	// Control: a well-formed alternate address still resolves and sends.
	const sent = await service.send(B_JID, { text: 'kontrol' }, { alternateAddress: '628333@s.whatsapp.net' })
	assert.equal(typeof sent.id, 'string')
	assert.equal(port.sent.length > 0, true)
	assert.equal(service.deadLetters().length, 0)
	service.dispose()
})

// ---- HB-809 add. 2: group send without members ------------------------------

test('HB-809 add. 2: a group send without members rejects up front and never dead-letters', async () => {
	const { port, events, service } = makeStubService()
	await assert.rejects(
		service.send(GROUP, { text: 'grup' }),
		(err) => err instanceof KernelError && err.code === 'messages/group-members-required'
	)
	await assert.rejects(
		service.send(GROUP, { text: 'grup' }, { groupMembers: [] }),
		(err) => err instanceof KernelError && err.code === 'messages/group-members-required'
	)
	assert.equal(service.deadLetters().length, 0)
	assert.equal(events.deadLetters.length, 0)
	assert.equal(port.sent.length, 0)

	// Control: with members the group send runs.
	const sent = await service.send(GROUP, { text: 'grup' }, { groupMembers: [B_JID] })
	assert.equal(typeof sent.id, 'string')
	assert.equal(service.deadLetters().length, 0)
	service.dispose()
})

test('HB-809 boundary: a genuine no-session send failure still dead-letters', async () => {
	const { signal, events, service } = makeStubService()
	signal.sessionMissing = true
	await assert.rejects(
		service.send(B_JID, { text: 'tanpa sesi' }),
		(err) => err instanceof KernelError && err.code === 'messages/no-session'
	)
	assert.equal(service.deadLetters().length, 1, 'a delivery failure the caller could not know up front stays a dead letter')
	assert.equal(events.deadLetters.length, 1)
	service.dispose()
})

// ---- HB-556 add. 4: device form and bare form serialise ----------------------

test('HB-556 add. 4: a device-form send waits behind a bare-form send to the same peer', async () => {
	const { signal, port, service } = makeStubService()
	let releaseGate
	signal.encryptGate = new Promise((resolve) => { releaseGate = resolve })

	const first = service.send(B_JID, { text: 'bare duluan' })
	await waitFor(() => signal.encryptCalls.length === 1, 'the bare-form send reached encrypt')

	const second = service.send(B_DEVICE, { text: 'device menyusul' })
	await settle()
	assert.equal(signal.encryptCalls.length, 1, 'the device-form send must not encrypt while the bare-form send holds the peer lock')

	releaseGate()
	signal.encryptGate = undefined
	const [firstResult, secondResult] = await Promise.all([first, second])
	assert.equal(typeof firstResult.id, 'string')
	assert.equal(typeof secondResult.id, 'string')
	assert.equal(signal.encryptCalls.length, 3, 'both sends encrypted strictly in sequence (the device send also synthesises the primary copy, HB-1057 add.8)')
	assert.equal(port.sent.filter((node) => node.tag === 'message').length, 2)
	service.dispose()
})

test('HB-556 add. 4 control: sends to different peers still run concurrently', async () => {
	const { signal, service } = makeStubService()
	let releaseGate
	signal.encryptGate = new Promise((resolve) => { releaseGate = resolve })

	const first = service.send(B_JID, { text: 'peer satu' })
	await waitFor(() => signal.encryptCalls.length === 1, 'the first send reached encrypt')
	const second = service.send('628444@s.whatsapp.net', { text: 'peer dua' })
	await settle()
	assert.equal(signal.encryptCalls.length, 2, 'a different peer is not serialised by the first peer lock')

	releaseGate()
	signal.encryptGate = undefined
	await Promise.all([first, second])
	service.dispose()
})

// ---- HB-698 add. 10: readMessages after dispose ------------------------------

test('HB-698 add. 10: readMessages after dispose refuses and sends no receipt', async () => {
	const { port, events, service } = makeStubService()
	port.inject(incomingTextNode(B_JID, 'IN-READ-1'))
	await waitFor(() => events.upserts.length === 1, 'the inbound message committed')

	const readReceipts = () => port.receipts().filter((node) => node.attrs.type === 'read')
	// Batch 3.1.2 amendment (fix1917): an async port ack defers
	// the count into a Promise<number> — only a judged ack
	// counts, so the control awaits the settled count.
	assert.equal(await service.readMessages(B_JID, ['IN-READ-1']), 1, 'control: before dispose the receipt is sent')
	assert.equal(readReceipts().length, 1)

	service.dispose()
	assert.throws(
		() => service.readMessages(B_JID, ['IN-READ-1']),
		(err) => err instanceof KernelError && err.code === 'messages/disposed'
	)
	assert.equal(readReceipts().length, 1, 'no read receipt frame leaves after dispose')
})
