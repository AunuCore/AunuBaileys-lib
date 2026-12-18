// fix328-fix1226 — HB-1082 addendum 3: a status post whose
// mentioned groups expanded to nobody (the host states it
// has no roster, or every participant is ourselves) fell
// to messages/broadcast-unsupported plus a dead letter,
// although the condition is caller input, not a lost
// delivery. It now takes the pre-frame
// messages/status-audience-empty verdict. Trials fail
// without the fix; controls pin the one-participant post
// and the lookup-failure verdict.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { SignalError } from '../dist/esm/kernel/errors.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'

console.log = () => {}
console.info = () => {}
console.warn = () => {}

const SELF = '628111@s.whatsapp.net'
const A_PN = '628222@s.whatsapp.net'
const GROUP = '120363123456789012@g.us'
const enc = new TextEncoder()
const settle = (ms = 80) => new Promise((resolve) => setTimeout(resolve, ms))

class StubSignal {
	constructor() { this.allSessions = true }
	async encryptForPeer(peerId) { return { kind: 'msg', body: enc.encode(`CT:${peerId}`) } }
	async decryptFromPeer() { throw new SignalError('decrypt-failed', 'unused') }
	async processPeerBundle() {}
	async ownPreKeyBundle() {
		return { registrationId: 1, identityKey: new Uint8Array([1]), signedPreKey: { keyId: 1, publicKey: new Uint8Array([2]), signature: new Uint8Array([3]) }, preKey: { keyId: 1, publicKey: new Uint8Array([4]) } }
	}
	async createGroupSession() { return { distributionMessage: new Uint8Array([1, 0xaa, 0x55]), keyId: 1 } }
	async rotateGroupSession() { return { distributionMessage: new Uint8Array([1, 0xaa, 0x55]), keyId: 2 } }
	async processGroupDistribution() {}
	async encryptForGroup(groupId, plaintext) { return plaintext }
	async decryptFromGroup() { throw new SignalError('decrypt-failed', 'unused') }
	async resetPeer() {}
	async peerSessionInfo() { return { registrationId: 4242, baseKey: 'base-key' } }
	async identityKeyPair() {
		const o = new Uint8Array(33); o[0] = 5; o.fill(12, 1)
		return { publicKey: o, privateKey: new Uint8Array(32).fill(13) }
	}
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
	framesTo(jid) { return this.sent.filter((n) => n.tag === 'message' && n.attrs.to === jid) }
}

const makeService = (extra = {}) => {
	const signal = new StubSignal()
	const port = new FakePort(signal, new IdentityMap())
	const bus = new TypedBus()
	const service = new MessagesService(port, bus, { sleep: () => Promise.resolve(), store: new MemoryMessageStore(), ...extra })
	service.start()
	return { port, service }
}

test('fix1226: a mentioned group with no participants is a pre-frame verdict, not a dead letter', async () => {
	const s = makeService({ groupParticipants: async () => [] })
	try {
		await assert.rejects(
			() => s.service.send('status@broadcast', { text: 'status' }, { statusMentions: [GROUP] }),
			(err) => err.code === 'messages/status-audience-empty'
		)
		assert.equal(s.service.deadLetters().length, 0)
		assert.equal(s.port.sent.length, 0)
	} finally {
		s.service.dispose?.()
	}
})

test('fix1226: a mentioned group of only ourselves is the same verdict', async () => {
	const s = makeService({ groupParticipants: async () => [SELF] })
	try {
		await assert.rejects(
			() => s.service.send('status@broadcast', { text: 'status' }, { statusMentions: [GROUP] }),
			(err) => err.code === 'messages/status-audience-empty'
		)
		assert.equal(s.service.deadLetters().length, 0)
		assert.equal(s.port.sent.length, 0)
	} finally {
		s.service.dispose?.()
	}
})

test('fix1226 control: one genuine participant posts', async () => {
	const s = makeService({ groupParticipants: async () => [A_PN] })
	try {
		await s.service.send('status@broadcast', { text: 'status' }, { statusMentions: [GROUP] })
		await settle()
		assert.equal(s.service.deadLetters().length, 0)
		assert.equal(s.port.framesTo('status@broadcast').length, 1)
	} finally {
		s.service.dispose?.()
	}
})

test('fix1226 control: a failing roster keeps its own verdict', async () => {
	const s = makeService({ groupParticipants: async () => { throw new Error('roster down') } })
	try {
		await assert.rejects(
			() => s.service.send('status@broadcast', { text: 'status' }, { statusMentions: [GROUP] }),
			(err) => err.code === 'messages/group-participants-failed'
		)
		assert.equal(s.service.deadLetters().length, 0)
	} finally {
		s.service.dispose?.()
	}
})
