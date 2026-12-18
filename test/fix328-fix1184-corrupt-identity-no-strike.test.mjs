// fix1184 (HB-609 addendum 119): the provider verdict
// signal/corrupt-identity names OUR OWN stored identity
// material, not the peer's ciphertext — yet it was counted
// as a peer decrypt strike, escalating into a reset of the
// healthy peer session that could never repair our own
// identity. The code joins the pre-decrypt validation set
// (like its sibling identity-failed): failures surface
// without strikes, escalation, or resets.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { SignalError } from '../dist/esm/kernel/errors.js'
import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { buildOutgoing } from '../dist/esm/services/content.js'
import { MessagesService, MemoryMessageStore } from '../dist/esm/services/messages.js'

const SELF = '628111@s.whatsapp.net'
const PLAIN = '628222@s.whatsapp.net'
const instantSleep = () => Promise.resolve()
const settle = () => new Promise((resolve) => setTimeout(resolve, 60))

class StubSignal {
	constructor(mode) {
		this.mode = mode
		this.resetPeerIds = []
	}

	async encryptForPeer(peerId, plaintext) {
		return { kind: 'pkmsg', body: plaintext }
	}

	async decryptFromPeer() {
		if (this.mode === 'corrupt-identity') {
			throw new SignalError('corrupt-identity', 'stored identity key pair is malformed')
		}

		if (this.mode === 'consumed') {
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
}

const makeService = (signal) => {
	const port = new FakePort(signal, new IdentityMap())
	const bus = new TypedBus()
	const events = { failures: [], escalations: [] }
	bus.on('messages.decrypt-failure', (event) => events.failures.push(event))
	bus.on('messages.decrypt-failure-escalation', (event) => events.escalations.push(event))
	const service = new MessagesService(port, bus, { sleep: instantSleep, store: new MemoryMessageStore() })
	service.start()
	return { port, events, service }
}

const peerNode = (id) => ({
	tag: 'message',
	attrs: { from: PLAIN, id, type: 'text', t: '1700000000' },
	content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: new Uint8Array([7, 7, 7]) }]
})

test('fix1184: corrupt-identity verdicts surface without strikes, escalation, or peer resets', async () => {
	const signal = new StubSignal('corrupt-identity')
	const { port, events, service } = makeService(signal)
	for (let index = 0; index < 3; index += 1) {
		port.inject(peerNode(`F1184-${index}`))
		await settle()
	}

	assert.equal(events.failures.length, 3)
	assert.equal(events.escalations.length, 0)
	assert.deepEqual(signal.resetPeerIds, [])
	service.dispose()
})

test('fix1184 control: genuine decrypt-failed strikes still escalate', async () => {
	const signal = new StubSignal('consumed')
	const { port, events, service } = makeService(signal)
	for (let index = 0; index < 3; index += 1) {
		port.inject(peerNode(`F1184C-${index}`))
		await settle()
	}

	assert.equal(events.failures.length, 3)
	assert.ok(events.escalations.length >= 1)
	service.dispose()
})
