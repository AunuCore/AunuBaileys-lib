// fix1183 (HB-627 addendum 28): the post-restart committed
// check consulted the stored chat id and its bare form but
// not its hosted twins — a message committed under
// `628222@hosted` and redelivered after a restart under
// `628222@s.whatsapp.net` missed the committed record, ran
// a decrypt whose ratchet key was already consumed, and
// struck the healthy session. The committed chat set now
// carries the hosted twins of every form.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { SignalError } from '../dist/esm/kernel/errors.js'
import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { buildOutgoing } from '../dist/esm/services/content.js'
import { MessagesService, MemoryMessageStore } from '../dist/esm/services/messages.js'

const SELF = '628111@s.whatsapp.net'
const PLAIN = '628222@s.whatsapp.net'
const HOSTED = '628222@hosted'
const instantSleep = () => Promise.resolve()
const settle = () => new Promise((resolve) => setTimeout(resolve, 60))

class StubSignal {
	constructor() {
		this.decryptCalls = 0
		this.resetPeerIds = []
		this.decryptMode = 'ok'
	}

	async encryptForPeer(peerId, plaintext) {
		return { kind: 'pkmsg', body: plaintext }
	}

	async decryptFromPeer() {
		this.decryptCalls += 1
		if (this.decryptMode === 'consumed') {
			throw new SignalError('decrypt-failed', 'ratchet message key already consumed')
		}

		return buildOutgoing({ text: 'halo' }).protoBytes
	}

	async processPeerBundle() {}
	async ownPreKeyBundle() {
		return { registrationId: 1, identityKey: new Uint8Array([1]), signedPreKey: { keyId: 1, publicKey: new Uint8Array([2]), signature: new Uint8Array([3]) }, preKey: { keyId: 1, publicKey: new Uint8Array([4]) } }
	}

	async createGroupSession() {
		return { distributionMessage: new Uint8Array([1, 0xaa, 0x55]), keyId: 1 }
	}

	async rotateGroupSession() {
		return { distributionMessage: new Uint8Array([1, 0xaa, 0x55]), keyId: 2 }
	}

	async processGroupDistribution() {}
	async encryptForGroup(groupId, plaintext) {
		return plaintext
	}

	async decryptFromGroup() {
		return buildOutgoing({ text: 'grup' }).protoBytes
	}

	async resetPeer(peerId) {
		this.resetPeerIds.push(peerId)
	}

	async peerSessionInfo() {
		return { registrationId: 4242, baseKey: 'base-key' }
	}

	async identityKeyPair() {
		const publicKey = new Uint8Array(33)
		publicKey[0] = 5
		publicKey.fill(12, 1)
		return { publicKey, privateKey: new Uint8Array(32).fill(13) }
	}

	async registrationId() {
		return 4242
	}
}

class FakePort {
	constructor(signal, identity) {
		this.signal = signal
		this.identity = identity
		this.meJid = SELF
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
		return { me: { id: this.meJid } }
	}

	async query() {
		throw new Error('query is not used')
	}

	sendNode(node) {
		this.sent.push(node)
	}

	inject(node) {
		for (const handler of [...(this.handlers.get(node.tag) ?? [])]) {
			handler(node)
		}
	}

	deliveryReceipts() {
		return this.sent.filter((node) => node.tag === 'receipt' && node.attrs.type === undefined)
	}
}

const makeService = (signal, identity, store) => {
	const port = new FakePort(signal, identity)
	const bus = new TypedBus()
	const events = { failures: [], escalations: [], upserts: [] }
	bus.on('messages.decrypt-failure', (event) => events.failures.push(event))
	bus.on('messages.decrypt-failure-escalation', (event) => events.escalations.push(event))
	bus.on('messages.upsert', ({ message }) => events.upserts.push(message))
	const service = new MessagesService(port, bus, { sleep: instantSleep, store })
	service.start()
	return { port, events, service }
}

const peerNode = (from, id) => ({
	tag: 'message',
	attrs: { from, id, type: 'text', t: '1700000000' },
	content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: new Uint8Array([7, 7, 7]) }]
})

test('fix1183: post-restart plain redelivery of a hosted-committed message receipts without decrypt or strike', async () => {
	const signal = new StubSignal()
	const identity = new IdentityMap()
	const store = new MemoryMessageStore()
	const first = makeService(signal, identity, store)
	first.port.inject(peerNode(HOSTED, 'F1183A'))
	await settle()
	assert.equal(first.events.upserts.length, 1)
	first.service.dispose()

	signal.decryptMode = 'consumed'
	const second = makeService(signal, identity, store)
	const decryptsBefore = signal.decryptCalls
	for (let index = 0; index < 3; index += 1) {
		second.port.inject(peerNode(PLAIN, 'F1183A'))
		await settle()
	}

	assert.equal(signal.decryptCalls, decryptsBefore)
	assert.equal(second.events.failures.length, 0)
	assert.equal(second.events.escalations.length, 0)
	assert.deepEqual(signal.resetPeerIds, [])
	assert.ok(second.port.deliveryReceipts().length >= 1)
	second.service.dispose()
})

test('fix1183 control: a genuinely new plain message after restart still decrypts', async () => {
	const signal = new StubSignal()
	const identity = new IdentityMap()
	const store = new MemoryMessageStore()
	const first = makeService(signal, identity, store)
	first.port.inject(peerNode(HOSTED, 'F1183B'))
	await settle()
	first.service.dispose()

	const second = makeService(signal, identity, store)
	second.port.inject(peerNode(PLAIN, 'F1183C'))
	await settle()
	assert.equal(second.events.upserts.length, 1)
	assert.equal(second.events.failures.length, 0)
	second.service.dispose()
})
