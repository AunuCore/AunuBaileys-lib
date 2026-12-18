// fix308-a-send.test.mjs — Batch A regression tests for release
// 3.0.8 (send-side):
// - HB-737 add. 3: the duplicate-id guard consults the peer's
//   alternate address form too — a record committed under the PN
//   form refuses a LID-addressed send with the same id and
//   different content (and the link learned up front changes
//   nothing); the identical-content cross-form re-send (HB-533)
//   stays allowed.
// - HB-737 add. 4: the guard also refuses an id already committed
//   as an INBOUND message ('messages/inbound-id-collision'), so a
//   colliding send can no longer shadow the peer's record and a
//   later retry receipt for the peer's message is still answered
//   not-in-store.
// - HB-704 add. 2: a no-session failure on the SECOND
//   encryptForPeer after bundle injection (1:1 send) maps to
//   'messages/no-session' instead of escaping as a raw SignalError
//   that burns the whole retry budget.
// - HB-704 add. 3: the same mapping at sendDistributionToMember.
//
// Harness follows the fix307-a stub style: TypedBus, a stub signal
// engine over a FakePort, deterministic + offline.
import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { KernelError, SignalError } from '../dist/esm/kernel/errors.js'
import { buildOutgoing } from '../dist/esm/services/content.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'

const SELF = '628111@s.whatsapp.net'
const B_JID = '628222@s.whatsapp.net'
const B_LID = '999000111@lid'
const GROUP = '120363000001@g.us'

const instantSleep = () => Promise.resolve()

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
		this.encryptCalls = []
		this.bundlePeerIds = []
		this.resetPeerIds = []
		// Number of upcoming encryptForPeer calls that fail with a
		// genuine no-session error (Infinity = every call).
		this.failEncryptTimes = 0
	}

	resetPeer(peerId) {
		this.resetPeerIds.push(peerId)
	}

	async encryptForPeer(peerId, plaintext) {
		this.encryptCalls.push(peerId)
		if (this.failEncryptTimes > 0) {
			this.failEncryptTimes -= 1
			throw new SignalError('encrypt-failed', 'failed to encrypt for peer: No session record')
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
		this.sent.push(node)
	}

	messagesTo(jid) {
		return this.sent.filter((node) => node.tag === 'message' && node.attrs.to === jid)
	}

	messageFrames() {
		return this.sent.filter((node) => node.tag === 'message')
	}
}

const makeStubService = (options = {}) => {
	const signal = new StubSignal()
	const port = new FakePort(signal, SELF)
	const bus = new TypedBus()
	const events = { deadLetters: [], retryNotFound: [], upserts: [] }
	bus.on('messages.dead-letter', (event) => events.deadLetters.push(event))
	bus.on('messages.retry-not-found', (event) => events.retryNotFound.push(event))
	bus.on('messages.upsert', ({ message }) => events.upserts.push(message))
	const service = new MessagesService(port, bus, { sleep: instantSleep, ...options })
	service.start()
	return { signal, port, bus, events, service }
}

const DUMMY_BUNDLE = { registrationId: 4242 }

// ---- HB-737 add. 3: the guard consults the alternate form ---------------------

test('HB-737 add. 3: a cross-form send with a committed id and different content is refused', async () => {
	const { port, events, service } = makeStubService()
	// The record commits under the PN form BEFORE the link is known.
	await service.send(B_JID, { text: 'first content' }, { messageId: 'X1' })
	assert.equal(port.messagesTo(B_JID).length, 1)
	port.identity.link(B_JID, B_LID)

	await assert.rejects(
		service.send(B_LID, { text: 'second content' }, { messageId: 'X1' }),
		(err) => err instanceof KernelError && err.code === 'messages/duplicate-message-id',
		'the LID-addressed send must see the record committed under the PN form'
	)
	assert.equal(port.messageFrames().length, 1, 'no second frame left under the same id')
	assert.equal(service.deadLetters().length, 0, 'a refused duplicate is a caller error, not delivery debt')
	assert.equal(events.deadLetters.length, 0)
	service.dispose()
})

test('HB-737 add. 3: a cross-form re-send with identical content stays allowed (HB-533)', async () => {
	const { port, service } = makeStubService()
	await service.send(B_JID, { text: 'same content' }, { messageId: 'X2' })
	port.identity.link(B_JID, B_LID)
	const resent = await service.send(B_LID, { text: 'same content' }, { messageId: 'X2' })
	assert.equal(resent.id, 'X2')
	assert.equal(port.messageFrames().length, 2, 'the legitimate re-send left under both forms')
	service.dispose()
})

test('HB-737 add. 3: the link learned before any send does not open the hole either', async () => {
	const { port, service } = makeStubService()
	port.identity.link(B_JID, B_LID)
	await service.send(B_JID, { text: 'first content' }, { messageId: 'X3' })
	await assert.rejects(
		service.send(B_LID, { text: 'second content' }, { messageId: 'X3' }),
		(err) => err instanceof KernelError && err.code === 'messages/duplicate-message-id'
	)
	assert.equal(port.messageFrames().length, 1)
	service.dispose()
})

// ---- HB-737 add. 4: the guard refuses inbound collisions ----------------------

test('HB-737 add. 4: a send whose id collides with a committed inbound record is refused', async () => {
	const store = new MemoryMessageStore()
	store.upsert(B_JID, { id: 'X9', chatId: B_JID, from: B_JID, fromMe: false, content: { text: 'PEER-ORIGINAL' }, timestamp: 1 })
	const { port, events, service } = makeStubService({ store })

	await assert.rejects(
		service.send(B_JID, { text: 'OUR-COLLIDING' }, { messageId: 'X9' }),
		(err) => err instanceof KernelError && err.code === 'messages/inbound-id-collision',
		'the colliding send is refused under its own code'
	)
	assert.equal(port.messageFrames().length, 0, 'no frame left under the peer\u2019s id')
	assert.equal(service.deadLetters().length, 0, 'a refused collision is a caller error, not delivery debt')
	const record = store.get(B_JID, 'X9')
	assert.equal(record.fromMe, false, 'the peer\u2019s record was not shadowed by an outbound record')
	assert.equal(record.content.text, 'PEER-ORIGINAL')

	// A retry receipt for the PEER's message is still answered
	// not-in-store — the reflection the guard exists to prevent.
	port.inject({ tag: 'receipt', attrs: { from: B_JID, id: 'X9', type: 'retry' } })
	await waitFor(() => events.retryNotFound.length === 1, 'the retry receipt was answered')
	assert.equal(events.retryNotFound[0].reason, 'not-in-store')
	assert.equal(port.messageFrames().length, 0, 'no re-send frame answered the peer\u2019s receipt')
	service.dispose()
})

// ---- HB-704 add. 2: the second 1:1 encrypt is mapped too ----------------------

test('HB-704 add. 2: a no-session failure on the second encrypt after bundle injection maps to messages/no-session', async () => {
	const { signal, port, service } = makeStubService()
	signal.failEncryptTimes = Infinity
	await assert.rejects(
		service.send(B_JID, { text: 'halo' }, { peerBundle: DUMMY_BUNDLE }),
		(err) => err instanceof KernelError && err.code === 'messages/no-session',
		'the second failure is the same permanent condition, mapped like the first'
	)
	// HB-1045: the per-device slot misses first, the legacy
	// bare-name candidate is tried, then the bundle is processed
	// and the device slot retried — three encrypts, one bundle,
	// one send attempt: the budget still is not burned.
	assert.deepEqual(signal.encryptCalls, ['628222.0', '628222.1', '628222.0'])
	assert.equal(signal.bundlePeerIds.length, 1, 'the bundle was processed exactly once')
	assert.equal(port.messageFrames().length, 0, 'no frame left')
	assert.equal(service.deadLetters().length, 1)
	assert.equal(service.deadLetters()[0].errorCode, 'messages/no-session')
	assert.equal(service.deadLetters()[0].attempts, 1)
	service.dispose()
})

test('HB-704 add. 2: when the second encrypt succeeds the send completes (control)', async () => {
	const { signal, port, service } = makeStubService()
	// Fail the device slot AND the legacy candidate (HB-1045),
	// so the post-bundle encrypt is the one that succeeds.
	signal.failEncryptTimes = 2
	const sent = await service.send(B_JID, { text: 'halo' }, { peerBundle: DUMMY_BUNDLE })
	assert.equal(sent.content.text, 'halo')
	assert.deepEqual(signal.encryptCalls, ['628222.0', '628222.1', '628222.0'])
	assert.equal(signal.bundlePeerIds.length, 1)
	assert.equal(port.messagesTo(B_JID).length, 1)
	assert.equal(service.deadLetters().length, 0)
	service.dispose()
})

// ---- HB-704 add. 3: the second distribution encrypt is mapped too -------------

test('HB-704 add. 3: a no-session failure on the distribution second encrypt maps to messages/no-session', async () => {
	const { signal, port, service } = makeStubService()
	signal.failEncryptTimes = Infinity
	await assert.rejects(
		service.send(GROUP, { text: 'grup' }, { groupMembers: [B_JID], groupPeerBundles: { '628222': DUMMY_BUNDLE } }),
		(err) => err instanceof KernelError && err.code === 'messages/no-session',
		'the distribution second failure is mapped like its first'
	)
	// HB-1045: device slot, legacy candidate, post-bundle
	// device retry — the same bundle is still processed once.
	assert.deepEqual(signal.encryptCalls, ['628222.0', '628222.1', '628222.0'])
	assert.equal(signal.bundlePeerIds.length, 1, 'the bundle was processed exactly once')
	assert.equal(port.messageFrames().length, 0, 'neither the distribution nor the group frame left')
	assert.equal(service.deadLetters().length, 1)
	assert.equal(service.deadLetters()[0].errorCode, 'messages/no-session')
	service.dispose()
})

test('HB-704 add. 3: when the distribution second encrypt succeeds the group send completes (control)', async () => {
	const { signal, port, service } = makeStubService()
	// Fail the device slot AND the legacy candidate (HB-1045),
	// so the post-bundle distribution encrypt succeeds.
	signal.failEncryptTimes = 2
	await service.send(GROUP, { text: 'grup' }, { groupMembers: [B_JID], groupPeerBundles: { '628222': DUMMY_BUNDLE } })
	assert.deepEqual(signal.encryptCalls, ['628222.0', '628222.1', '628222.0'])
	assert.equal(signal.bundlePeerIds.length, 1)
	assert.equal(port.messageFrames().length, 2, 'the distribution frame and the group frame both left')
	assert.equal(service.deadLetters().length, 0)
	service.dispose()
})
