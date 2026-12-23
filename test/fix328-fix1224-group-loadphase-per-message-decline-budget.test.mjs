// fix328-fix1224 — HB-609 addendum 121: the group
// load-phase ack verdict spent the channel run, so in a
// burst ahead of the distribution the third distinct
// message acked away although it had never been
// redelivered once — and the ack-away point sent no
// receipt and left no dead letter. The ack verdict now
// spends a per-message decline budget; the channel run
// keeps the escalation, and the ack-away point sends the
// participant-named recovery receipt and dead-letters
// once. Trials fail without the fix.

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

test('fix1224: a burst ahead of the distribution declines every distinct message', async () => {
	const signal = new StubSignal()
	signal.mode = 'no-sender-key'
	const s = makeService(signal)
	try {
		const acks = []
		for (let i = 1; i <= 5; i++) { acks.push(await s.port.inject(groupNode(`F1224G${i}`))); await settle() }
		assert.deepEqual(acks, ['ACK_DECLINED', 'ACK_DECLINED', 'ACK_DECLINED', 'ACK_DECLINED', 'ACK_DECLINED'])
		assert.equal(s.events.failures.length, 5)
		assert.equal(s.events.escalations.length, 1)
		assert.equal(s.events.deadLetters.length, 0)

		signal.mode = 'ok'
		const acks2 = []
		for (let i = 1; i <= 5; i++) { acks2.push(await s.port.inject(groupNode(`F1224G${i}`))); await settle() }
		assert.deepEqual(acks2, ['ACKED', 'ACKED', 'ACKED', 'ACKED', 'ACKED'])
		assert.equal(s.events.upserts.length, 5)
	} finally {
		s.service.dispose?.()
	}
})

test('fix1224: one message exhausting its budget acks away with receipt and dead letter', async () => {
	const signal = new StubSignal()
	signal.mode = 'no-sender-key'
	const s = makeService(signal)
	try {
		const acks = []
		for (let i = 0; i < 3; i++) { acks.push(await s.port.inject(groupNode('F1224X1'))); await settle() }
		assert.deepEqual(acks, ['ACK_DECLINED', 'ACK_DECLINED', 'ACKED'])
		// Batch 3.1.3 amendment (fix1961): redeliveries of one id
		// no longer advance the channel load run, so two distinct
		// failing ids complete the run to its escalation; the
		// per-message budget, receipt and dead letter above are
		// the target message's own.
		for (const id of ['F1224X2', 'F1224X3']) { await s.port.inject(groupNode(id)); await settle() }
		assert.equal(s.events.escalations.length, 1)
		assert.equal(s.port.receiptsOfType('retry').length, 1)
		assert.equal(s.port.receiptsOfType('retry')[0].attrs.participant, PEER)
		assert.equal(s.events.deadLetters.length, 1)
	} finally {
		s.service.dispose?.()
	}
})
