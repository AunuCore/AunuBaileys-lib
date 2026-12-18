// fix328-fix1230 — HB-636 addendum 57: a corrupt
// canonical slot skipped the alternate candidate walk the
// no-session verdict runs, so a peer reachable under the
// alternate name form failed permanently although a live
// session sat there. Both corrupt arms now run the walk
// after the reset. Trials fail without the fix; controls
// pin the no-session walk and the genuine dead end.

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
const A_LID = '628999@lid'
const GROUP = '120363123456789012@g.us'
const enc = new TextEncoder()
const settle = (ms = 80) => new Promise((resolve) => setTimeout(resolve, ms))

class StubSignal {
	constructor() {
		this.sessions = new Set()
		this.corrupt = new Set()
		this.encryptSlots = []
		this.resetSlots = []
	}
	async encryptForPeer(peerId) {
		this.encryptSlots.push(peerId)
		if (this.corrupt.has(peerId)) throw new SignalError('corrupt-session', `session record for ${peerId} fails its load guard`)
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
	async resetPeer(peerId) { this.resetSlots.push(peerId); this.corrupt.delete(peerId); this.sessions.delete(peerId) }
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
	const identity = new IdentityMap()
	identity.link(A_PN, A_LID)
	const signal = new StubSignal()
	const port = new FakePort(signal, identity)
	const bus = new TypedBus()
	const events = { distFailed: [] }
	bus.on('messages.group-distribution-failed', (e) => events.distFailed.push(e))
	const service = new MessagesService(port, bus, { sleep: () => Promise.resolve(), store: new MemoryMessageStore() })
	service.start()
	return { port, service, signal, events }
}

test('fix1230: a corrupt canonical slot walks to the live alternate session', async () => {
	const s = makeService()
	try {
		s.signal.sessions.add('lid-628999.0')
		s.signal.corrupt.add('628222.0')
		await s.service.send(A_LID, { text: 'halo lid' })
		assert.equal(s.port.framesTo(A_LID).length, 1)
		assert.ok(s.signal.encryptSlots.includes('lid-628999.0'), 'the alternate slot was tried')
		assert.deepEqual(s.signal.resetSlots, ['628222.0'])
	} finally {
		s.service.dispose?.()
	}
})

test('fix1230: group distribution reaches the member through the alternate slot', async () => {
	const s = makeService()
	try {
		s.signal.sessions.add('lid-628999.0')
		s.signal.corrupt.add('628222.0')
		await s.service.send(GROUP, { text: 'halo grup' }, { groupMembers: [A_LID] })
		await settle()
		assert.equal(s.port.framesTo(GROUP).length, 1)
		assert.equal(s.events.distFailed.length, 0)
	} finally {
		s.service.dispose?.()
	}
})

test('fix1230 control: a missing canonical session walks the same way', async () => {
	const s = makeService()
	try {
		s.signal.sessions.add('lid-628999.0')
		await s.service.send(A_LID, { text: 'halo lid' })
		assert.equal(s.port.framesTo(A_LID).length, 1)
		assert.deepEqual(s.signal.resetSlots, [])
	} finally {
		s.service.dispose?.()
	}
})

test('fix1230 control: corrupt with no alternate session stays a permanent failure', async () => {
	const s = makeService()
	try {
		s.signal.corrupt.add('628222.0')
		await assert.rejects(
			() => s.service.send(A_LID, { text: 'buntu' }),
			(err) => err.code === 'messages/no-session'
		)
		assert.deepEqual(s.signal.resetSlots, ['628222.0'])
	} finally {
		s.service.dispose?.()
	}
})
