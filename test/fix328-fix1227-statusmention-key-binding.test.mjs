// fix328-fix1227 — HB-914 addendum 19: the statusMention
// key was never collected by assertTargetBoundKeys, so a
// notice naming a third party as the status author (or a
// group chat as the status post) encoded verbatim and
// framed. The key now binds to the internal notice shape:
// status chat, fromMe, ourselves as author. Trials fail
// without the fix; controls pin the genuine notice and
// the reaction binding.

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
const C_PN = '628333@s.whatsapp.net'
const GROUP = '120363123456789012@g.us'
const enc = new TextEncoder()

class StubSignal {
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

const makeService = () => {
	const port = new FakePort(new StubSignal(), new IdentityMap())
	const bus = new TypedBus()
	const service = new MessagesService(port, bus, { sleep: () => Promise.resolve(), store: new MemoryMessageStore() })
	service.start()
	return { port, service }
}

test('fix1227: a forged status author is refused before any frame', async () => {
	const s = makeService()
	try {
		await assert.rejects(
			() => s.service.send(A_PN, { statusMention: { key: { chat: 'status@broadcast', id: 'FORGED1', fromMe: false, participant: C_PN } } }),
			(err) => err.code === 'messages/invalid-input'
		)
		assert.equal(s.port.framesTo(A_PN).length, 0)
	} finally {
		s.service.dispose?.()
	}
})

test('fix1227: a group key chat is refused', async () => {
	const s = makeService()
	try {
		await assert.rejects(
			() => s.service.send(A_PN, { statusMention: { key: { chat: GROUP, id: 'FORGED2', fromMe: true, participant: SELF } } }),
			(err) => err.code === 'messages/invalid-input'
		)
		assert.equal(s.port.framesTo(A_PN).length, 0)
	} finally {
		s.service.dispose?.()
	}
})

test('fix1227: a self-authored key without fromMe is refused', async () => {
	const s = makeService()
	try {
		await assert.rejects(
			() => s.service.send(A_PN, { statusMention: { key: { chat: 'status@broadcast', id: 'FORGED3', fromMe: false, participant: SELF } } }),
			(err) => err.code === 'messages/invalid-input'
		)
		assert.equal(s.port.framesTo(A_PN).length, 0)
	} finally {
		s.service.dispose?.()
	}
})

test('fix1227 control: the genuine internal notice shape sends', async () => {
	const s = makeService()
	try {
		await s.service.send(A_PN, { statusMention: { key: { chat: 'status@broadcast', id: 'LEGIT1', fromMe: true, participant: SELF } } })
		assert.equal(s.port.framesTo(A_PN).length, 1)
	} finally {
		s.service.dispose?.()
	}
})

test('fix1227 control: a forged reaction author stays refused', async () => {
	const s = makeService()
	try {
		await assert.rejects(
			() => s.service.send(A_PN, { reaction: { key: { chat: A_PN, id: 'R1', fromMe: false, participant: C_PN }, emoji: 'x' } }),
			(err) => err.code === 'messages/invalid-input'
		)
		assert.equal(s.port.framesTo(A_PN).length, 0)
	} finally {
		s.service.dispose?.()
	}
})
