// fix328-fix1223 — HB-540 addendum 5: corrupt sender-key
// state escalated at threshold 1 and acked away on the
// same verdict, so a wire inversion (ciphertext ahead of
// its healing distribution) lost the message the
// distribution was about to make readable. Escalation
// still fires at the first failure, but the ack-away now
// waits out the per-message decline budget. The trial
// fails without the fix; the no-sender-key control pins
// the decline behaviour.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { ACK_DECLINED } from '../dist/esm/client/client.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { SignalError } from '../dist/esm/kernel/errors.js'
import { buildOutgoing } from '../dist/esm/services/content.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'

console.log = () => {}
console.info = () => {}
console.warn = () => {}

const SELF = '628111@s.whatsapp.net'
const PEER = '628222@s.whatsapp.net'
const GROUP = '120363123456789012@g.us'
const settle = () => new Promise((resolve) => setTimeout(resolve, 60))
const key33 = (fill) => { const k = new Uint8Array(33); k[0] = 5; k.fill(fill, 1); return k }

class StubSignal {
	constructor() { this.mode = 'ok' }
	async encryptForPeer(peerId, plaintext) { return { kind: 'pkmsg', body: plaintext } }
	async decryptFromPeer() { return buildOutgoing({ text: 'halo' }).protoBytes }
	async processPeerBundle() {}
	async ownPreKeyBundle() {
		return {
			signedPreKey: { keyId: 1, keyPair: { publicKey: key33(7), privateKey: new Uint8Array(32).fill(9) }, signature: new Uint8Array(64).fill(3) },
			preKeys: [{ keyId: 1, keyPair: { publicKey: key33(6), privateKey: new Uint8Array(32).fill(8) } }],
			signedPreKeyChanged: false
		}
	}
	async createGroupSession() { return { distributionMessage: new Uint8Array([1, 0xaa, 0x55]), keyId: 1 } }
	async rotateGroupSession() { return { distributionMessage: new Uint8Array([1, 0xaa, 0x55]), keyId: 2 } }
	async processGroupDistribution() {}
	async encryptForGroup(groupId, plaintext) { return plaintext }
	async decryptFromGroup() {
		if (this.mode === 'corrupt-state') throw new SignalError('corrupt-sender-key-state', 'stored sender-key state fails its load guard')
		if (this.mode === 'no-sender-key') throw new SignalError('no-sender-key', 'group ciphertext iteration was evicted from the skipped-key window before it was ever delivered')
		return buildOutgoing({ text: 'grup' }).protoBytes
	}
	async resetPeer() {}
	async peerSessionInfo() { return { registrationId: 4242, baseKey: 'base-key' } }
	async identityKeyPair() { return { publicKey: key33(12), privateKey: new Uint8Array(32).fill(13) } }
	async registrationId() { return 4242 }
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
		if (!set) { set = new Set(); this.handlers.set(tag, set) }
		set.add(handler)
		return () => set.delete(handler)
	}
	state() { return 'registered' }
	creds() { return { me: { id: this.meJid } } }
	async query() { throw new Error('query is not used') }
	sendNode(node) { this.sent.push(node) }
	async inject(node) {
		const results = []
		for (const h of [...(this.handlers.get(node.tag) ?? [])]) results.push(await h(node))
		return results.some((r) => r === ACK_DECLINED) ? 'ACK_DECLINED' : 'ACKED'
	}
}

const makeService = (signal) => {
	const port = new FakePort(signal, new IdentityMap())
	const bus = new TypedBus()
	const events = { failures: [], escalations: [], upserts: [] }
	bus.on('messages.decrypt-failure', (e) => events.failures.push(e))
	bus.on('messages.decrypt-failure-escalation', (e) => events.escalations.push(e))
	bus.on('messages.upsert', ({ message }) => events.upserts.push(message))
	const service = new MessagesService(port, bus, { sleep: () => Promise.resolve(), store: new MemoryMessageStore() })
	service.start()
	return { port, events, service }
}
const groupNode = (id) => ({
	tag: 'message',
	attrs: { from: GROUP, participant: PEER, id, type: 'text', t: '1700000000' },
	content: [{ tag: 'enc', attrs: { v: '2', type: 'skmsg' }, content: new Uint8Array([7, 7, 7]) }]
})

test('fix1223: corrupt state escalates at once but declines the ack for the healing distribution', async () => {
	const signal = new StubSignal()
	signal.mode = 'corrupt-state'
	const s = makeService(signal)
	try {
		const ack1 = await s.port.inject(groupNode('F1223G1'))
		await settle()
		assert.equal(ack1, 'ACK_DECLINED')
		assert.deepEqual(s.events.failures.map((f) => f.code), ['signal/corrupt-sender-key-state'])
		assert.equal(s.events.escalations.length, 1)

		signal.mode = 'ok'
		const ack2 = await s.port.inject(groupNode('F1223G1'))
		await settle()
		assert.equal(ack2, 'ACKED')
		assert.equal(s.events.upserts.length, 1)
	} finally {
		s.service.dispose?.()
	}
})

test('fix1223 control: no-sender-key declines then decrypts on redelivery', async () => {
	const signal = new StubSignal()
	signal.mode = 'no-sender-key'
	const s = makeService(signal)
	try {
		const ack1 = await s.port.inject(groupNode('F1223C1'))
		await settle()
		assert.equal(ack1, 'ACK_DECLINED')
		signal.mode = 'ok'
		const ack2 = await s.port.inject(groupNode('F1223C1'))
		await settle()
		assert.equal(ack2, 'ACKED')
		assert.equal(s.events.upserts.length, 1)
		assert.equal(s.events.escalations.length, 0)
	} finally {
		s.service.dispose?.()
	}
})
