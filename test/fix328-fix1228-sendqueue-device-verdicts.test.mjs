// fix328-fix1228 — HB-858 addendum 23: the SendQueue gate
// copy had no device verdict, so a group target with a
// device suffix and a device past 255 passed the gate,
// burned the pacing window, and only then earned the
// port's refusal. The queue copy now mirrors the send
// path's deviceIndexOf verdicts. Trials fail without the
// fix; controls pin the direct refusal and legit pacing.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { SignalError } from '../dist/esm/kernel/errors.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'
import { SendQueue } from '../dist/esm/services/send-queue.js'

console.log = () => {}
console.info = () => {}
console.warn = () => {}

const SELF = '628111@s.whatsapp.net'
const A_PN = '628222@s.whatsapp.net'
const A_DEV5 = '628222:5@s.whatsapp.net'
const GROUP = '120363123456789012@g.us'
const GROUP_DEV = '120363123456789012:5@g.us'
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
}

const makeService = () => {
	const port = new FakePort(new StubSignal(), new IdentityMap())
	const bus = new TypedBus()
	const service = new MessagesService(port, bus, { sleep: () => Promise.resolve(), store: new MemoryMessageStore() })
	service.start()
	return { port, service }
}

test('fix1228: a group target with a device suffix is refused at the queue gate, burning no window', async () => {
	const s = makeService()
	let now = 1000000
	const starts = []
	const queue = new SendQueue(async (chatId, content) => { starts.push(`${chatId}@${now}`); return s.service.send(chatId, content, chatId === GROUP_DEV ? { groupMembers: [A_PN] } : {}) }, {
		maxPerMinute: 1,
		now: () => now,
		sleep: async (ms) => { now += ms }
	})
	try {
		await assert.rejects(() => queue.send(GROUP_DEV, { text: 'hantu' }), (err) => err.code === 'runtime/send-queue-invalid-entry')
		await queue.send(A_PN, { text: 'sah' })
		assert.deepEqual(starts, [`${A_PN}@1000000`], 'the ghost never reached the port and the legit send kept its slot')
	} finally {
		queue.dispose()
		s.service.dispose?.()
	}
})

test('fix1228: a device past 255 is refused at the queue gate', async () => {
	const s = makeService()
	let now = 1000000
	const starts = []
	const queue = new SendQueue(async (chatId, content) => { starts.push(`${chatId}@${now}`); return s.service.send(chatId, content) }, {
		maxPerMinute: 1,
		now: () => now,
		sleep: async (ms) => { now += ms }
	})
	try {
		await assert.rejects(() => queue.send('628222:999@s.whatsapp.net', { text: 'hantu2' }), (err) => err.code === 'runtime/send-queue-invalid-entry')
		assert.deepEqual(starts, [])
	} finally {
		queue.dispose()
		s.service.dispose?.()
	}
})

test('fix1228 control: the send gate refuses the same spellings directly', async () => {
	const s = makeService()
	try {
		await assert.rejects(
			() => s.service.send(GROUP_DEV, { text: 'x' }, { groupMembers: [A_PN] }),
			(err) => err.code === 'messages/invalid-target'
		)
		await assert.rejects(
			() => s.service.send('628222:999@s.whatsapp.net', { text: 'x' }),
			(err) => err.code === 'messages/invalid-target'
		)
	} finally {
		s.service.dispose?.()
	}
})

test('fix1228 control: a keyable companion device passes the queue gate', async () => {
	const s = makeService()
	const starts = []
	const queue = new SendQueue(async (chatId, content) => { starts.push(chatId); return s.service.send(chatId, content) }, {
		now: () => 1000000,
		sleep: async () => {}
	})
	try {
		await queue.send(A_DEV5, { text: 'sah' })
		assert.deepEqual(starts, [A_DEV5])
	} finally {
		queue.dispose()
		s.service.dispose?.()
	}
})
