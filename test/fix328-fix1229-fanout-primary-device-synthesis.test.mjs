// fix328-fix1229 — HB-1057 addendum 8: a fan-out roster
// without the primary device (companion-only) never tried
// the primary, so a peer whose phone alone could answer
// read as a plain delivery while the phone stayed dark.
// The resolver now synthesises the primary when the
// roster carries none; its failure is the addendum 7
// visible verdict. Trials fail without the fix; controls
// pin the full roster and the live primary.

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
const A_DEV5 = '628222:5@s.whatsapp.net'
const enc = new TextEncoder()

class StubSignal {
	constructor() { this.sessions = new Set(['628222.5']) }
	async encryptForPeer(peerId) {
		if (!this.sessions.has(peerId)) throw new SignalError('no-session', `no session for ${peerId}`)
		return { kind: 'msg', body: enc.encode(`CT:${peerId}`) }
	}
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
	const port = new FakePort(new StubSignal(), new IdentityMap())
	const bus = new TypedBus()
	const events = { fanoutFailed: [] }
	bus.on('messages.fanout-failed', (e) => events.fanoutFailed.push(e))
	const service = new MessagesService(port, bus, { sleep: () => Promise.resolve(), store: new MemoryMessageStore(), ...extra })
	service.start()
	return { port, service, events }
}

test('fix1229: a companion-only roster now tries the primary and reports its failure', async () => {
	const s = makeService()
	try {
		s.service.noteDevices(A_PN, [A_DEV5])
		await assert.rejects(
			() => s.service.send(A_DEV5, { text: 'ke perangkat' }),
			(err) => err.code === 'messages/no-session'
		)
		assert.equal(s.events.fanoutFailed.length, 1)
		assert.equal(s.service.deadLetters().length, 1)
		assert.equal(s.port.framesTo(A_PN).length, 0)
	} finally {
		s.service.dispose?.()
	}
})

test('fix1229: an explicit companion-only peerDevices list tries the primary too', async () => {
	const s = makeService()
	try {
		await assert.rejects(
			() => s.service.send(A_DEV5, { text: 'eksplisit' }, { peerDevices: [A_DEV5] }),
			(err) => err.code === 'messages/no-session'
		)
		assert.equal(s.events.fanoutFailed.length, 1)
	} finally {
		s.service.dispose?.()
	}
})

test('fix1229 control: the full roster reports the same primary failure', async () => {
	const s = makeService()
	try {
		s.service.noteDevices(A_PN, [A_PN, A_DEV5])
		await assert.rejects(
			() => s.service.send(A_DEV5, { text: 'lengkap' }),
			(err) => err.code === 'messages/no-session'
		)
		assert.equal(s.events.fanoutFailed.length, 1)
	} finally {
		s.service.dispose?.()
	}
})

test('fix1229 control: a live primary session delivers the companion-only roster', async () => {
	const s = makeService()
	try {
		s.port.signal.sessions.add('628222.0')
		s.service.noteDevices(A_PN, [A_DEV5])
		await s.service.send(A_DEV5, { text: 'hidup' })
		const frames = s.port.framesTo(A_DEV5)
		assert.equal(frames.length, 1)
		const participants = frames[0].content.find((node) => node.tag === 'participants')
		assert.deepEqual(participants.content.map((node) => node.attrs.jid), [A_DEV5, A_PN])
		assert.equal(s.events.fanoutFailed.length, 0)
	} finally {
		s.service.dispose?.()
	}
})
