// fix328-fix1225 — HB-609 addendum 122: a group signature
// failure (invalid-ciphertext, signature arm) took the
// plain validation surface forever — a stored signing key
// diverged from the sender's wedged the channel with no
// persistence count and no escalation. The signature arm
// now takes persistence accounting and escalates like the
// derived-key arm. Trials fail without the fix; controls
// pin the derived arm and the 1:1 MAC run.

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
	constructor() { this.mode = 'ok'; this.resetPeerIds = [] }
	async encryptForPeer(peerId, plaintext) { return { kind: 'pkmsg', body: plaintext } }
	async decryptFromPeer() {
		if (this.mode === 'mac') throw new SignalError('invalid-ciphertext', 'decryptFromPeer: ratchet message fails its MAC on a known receiving chain')
		return buildOutgoing({ text: 'halo' }).protoBytes
	}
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
		if (this.mode === 'sig-fail') throw new SignalError('invalid-ciphertext', 'group ciphertext signature does not verify')
		if (this.mode === 'derived-fail') throw new SignalError('invalid-ciphertext', 'group ciphertext does not decrypt under the derived message key')
		return buildOutgoing({ text: 'grup' }).protoBytes
	}
	async resetPeer(peerId) { this.resetPeerIds.push(peerId) }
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
	receiptsOfType(type) { return this.sent.filter((n) => n.tag === 'receipt' && n.attrs.type === type) }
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
const peerNode = (id) => ({
	tag: 'message',
	attrs: { from: PEER, id, type: 'text', t: '1700000000' },
	content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: new Uint8Array([7, 7, 7]) }]
})

test('fix1225: a persistent group signature failure escalates', async () => {
	const signal = new StubSignal()
	signal.mode = 'sig-fail'
	const s = makeService(signal)
	try {
		for (let i = 1; i <= 5; i++) { await s.port.inject(groupNode(`F1225G${i}`)); await settle() }
		assert.equal(s.events.failures.length, 5)
		assert.deepEqual([...new Set(s.events.failures.map((f) => f.code))], ['signal/invalid-ciphertext'])
		assert.ok(s.events.escalations.length >= 1, 'the diverged signing key reaches the host escalation surface')
		assert.deepEqual(signal.resetPeerIds, [], 'a group escalation never resets the 1:1 session')
	} finally {
		s.service.dispose?.()
	}
})

test('fix1225 control: the derived-key arm still escalates', async () => {
	const signal = new StubSignal()
	signal.mode = 'derived-fail'
	const s = makeService(signal)
	try {
		for (let i = 1; i <= 3; i++) { await s.port.inject(groupNode(`F1225D${i}`)); await settle() }
		assert.equal(s.events.failures.length, 3)
		assert.equal(s.events.escalations.length, 1)
	} finally {
		s.service.dispose?.()
	}
})

test('fix1225 control: the 1:1 MAC run still escalates and resets', async () => {
	const signal = new StubSignal()
	signal.mode = 'mac'
	const s = makeService(signal)
	try {
		for (let i = 1; i <= 3; i++) { await s.port.inject(peerNode(`F1225P${i}`)); await settle() }
		assert.equal(s.events.failures.length, 3)
		assert.equal(s.events.escalations.length, 1)
		assert.deepEqual(signal.resetPeerIds, ['628222.0'])
	} finally {
		s.service.dispose?.()
	}
})
