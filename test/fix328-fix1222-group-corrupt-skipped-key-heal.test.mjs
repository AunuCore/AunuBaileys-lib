// fix328-fix1222 — HB-627 addendum 30: the group
// corrupt-skipped-key verdict counted as a strike and
// acked away with no recovery receipt, although the
// engine evicts the corrupt slot precisely so a redelivery
// draws redistribution. The verdict now takes the group
// load-phase accounting: persistence without a strike,
// declines under the per-message budget, and the
// participant-named recovery receipt at the ack-away
// point. Trials fail without the fix; the 1:1 control
// pins the bundled-receipt class.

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
		if (this.mode === 'corrupt-skipped') throw new SignalError('corrupt-skipped-key', 'ratchet message does not decrypt under the stored skipped message key')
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
		if (this.mode === 'corrupt-skipped') throw new SignalError('corrupt-skipped-key', 'group ciphertext does not decrypt under the stored skipped message key')
		if (this.mode === 'no-sender-key') throw new SignalError('no-sender-key', 'group ciphertext iteration was evicted from the skipped-key window before it was ever delivered')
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
		return () => { set.delete(handler) } // fix2024: void ack; delete() boolean is a refused primitive ack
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
	const events = { failures: [], escalations: [], upserts: [], deadLetters: [] }
	bus.on('messages.decrypt-failure', (e) => events.failures.push(e))
	bus.on('messages.decrypt-failure-escalation', (e) => events.escalations.push(e))
	bus.on('messages.upsert', ({ message }) => events.upserts.push(message))
	bus.on('messages.dead-letter', (e) => events.deadLetters.push(e))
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

test('fix1222: group corrupt-skipped-key declines, then acks away with a recovery receipt', async () => {
	const signal = new StubSignal()
	signal.mode = 'corrupt-skipped'
	const s = makeService(signal)
	try {
		const acks = []
		for (let i = 0; i < 3; i++) { acks.push(await s.port.inject(groupNode('F1222G1'))); await settle() }
		assert.deepEqual(acks, ['ACK_DECLINED', 'ACK_DECLINED', 'ACKED'])
		assert.deepEqual(s.events.failures.map((f) => f.code), [
			'signal/corrupt-skipped-key',
			'signal/corrupt-skipped-key',
			'signal/corrupt-skipped-key'
		])
		// Batch 3.1.3 amendment (fix1961): redeliveries of one id
		// no longer advance the channel load run, so two distinct
		// failing ids complete the run to its escalation; the
		// per-message budget, receipt and dead letter are the
		// target message's own.
		for (const id of ['F1222G2', 'F1222G3']) { await s.port.inject(groupNode(id)); await settle() }
		assert.equal(s.events.escalations.length, 1)
		assert.equal(s.port.receiptsOfType('retry').length, 1)
		assert.equal(s.port.receiptsOfType('retry')[0].attrs.participant, PEER)
		assert.equal(s.events.deadLetters.length, 1)
		assert.deepEqual(signal.resetPeerIds, [])
	} finally {
		s.service.dispose?.()
	}
})

test('fix1222 control: 1:1 corrupt-skipped-key draws the bundled receipt without escalation', async () => {
	const signal = new StubSignal()
	signal.mode = 'corrupt-skipped'
	const s = makeService(signal)
	try {
		const ack = await s.port.inject(peerNode('F1222P1'))
		await settle()
		assert.equal(ack, 'ACKED')
		assert.deepEqual(s.events.failures.map((f) => f.code), ['signal/corrupt-skipped-key'])
		assert.equal(s.events.escalations.length, 0)
		assert.equal(s.port.receiptsOfType('retry').length, 1)
		assert.deepEqual(signal.resetPeerIds, [])
	} finally {
		s.service.dispose?.()
	}
})
