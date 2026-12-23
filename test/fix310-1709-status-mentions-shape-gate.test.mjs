// fix310-1709-status-mentions-shape-gate.test.mjs —
// HB-1082 addendum 7 (fix1709): a non-array
// statusMentions option rode through send()'s fan-out
// shape validation (which covered the three sibling
// lists) and reached a .some call, escaping as a raw
// TypeError instead of the structured invalid-input
// verdict. The shape loop now covers statusMentions.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { KernelError } from '../dist/esm/kernel/errors.js'
import { buildOutgoing } from '../dist/esm/services/content.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'

const SELF = '628111@s.whatsapp.net'
const B = '628222@s.whatsapp.net'
const C = '628333@s.whatsapp.net'

class StubSignal {
	resetPeer() {}
	async encryptForPeer(peerId, plaintext) {
		return { kind: 'pkmsg', body: plaintext }
	}
	async decryptFromPeer() {
		return buildOutgoing({ text: 'balasan' }).protoBytes
	}
	async processPeerBundle() {}
	async ownPreKeyBundle() {
		return {
			registrationId: 1,
			identityKey: new Uint8Array([1]),
			signedPreKey: { keyId: 1, publicKey: new Uint8Array([2]), signature: new Uint8Array([3]) },
			preKey: { keyId: 1, publicKey: new Uint8Array([4]) }
		}
	}
	async createGroupSession() {
		return { distributionMessage: new Uint8Array([1, 0xaa, 0x55]), keyId: 1 }
	}
	async processGroupDistribution() {}
	async encryptForGroup(groupId, plaintext) {
		return plaintext
	}
	async decryptFromGroup() {
		return buildOutgoing({ text: 'grup' }).protoBytes
	}
	async identityKeyPair() {
		const out = new Uint8Array(33)
		out[0] = 5
		out.fill(12, 1)
		return { publicKey: out, privateKey: new Uint8Array(32).fill(13) }
	}
	async registrationId() {
		return 4242
	}
}

class FakePort {
	constructor(meJid) {
		this.signal = new StubSignal()
		this.identity = new IdentityMap()
		this.meJid = meJid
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
		return this.meJid ? { me: { id: this.meJid } } : undefined
	}
	async query() {
		throw new Error('query is not used')
	}
	async sendNode(node) {
		this.sent.push(node)
	}
	async sendNodeTracked(node) {
		this.sent.push(node)
	}
	messageFrames() {
		return this.sent.filter((node) => node.tag === 'message')
	}
}

const makeService = () => {
	const port = new FakePort(SELF)
	const bus = new TypedBus()
	const store = new MemoryMessageStore()
	const service = new MessagesService(port, bus, { sleep: async () => {}, store, groupParticipants: async () => [B, C] })
	service.start()
	return { port, service }
}

const run = async (fn) => {
	const { port, service } = makeService()
	let err
	try {
		await fn(service)
	} catch (e) {
		err = e
	}
	const frames = port.messageFrames().length
	const dead = service.deadLetters().length
	service.dispose()
	return { err, frames, dead }
}

const assertInvalidInput = ({ err, frames, dead }) => {
	assert.ok(err instanceof KernelError, `structured verdict, not a raw throw (got ${err?.constructor?.name})`)
	assert.equal(err.code, 'messages/invalid-input')
	assert.equal(frames, 0)
	assert.equal(dead, 0)
}

test('control: a non-array peerDevices refuses structured', async () => {
	assertInvalidInput(await run((s) => s.send(B, { text: 'x' }, { peerDevices: 'not-an-array' })))
})

test('control: a valid statusMentions array sends', async () => {
	const { err, frames } = await run((s) => s.send('status@broadcast', { text: 'x' }, { statusAudience: [B], statusMentions: [B] }))
	assert.equal(err, undefined)
	assert.ok(frames > 0)
})

test('a string statusMentions refuses structured, never a raw TypeError', async () => {
	assertInvalidInput(await run((s) => s.send('status@broadcast', { text: 'x' }, { statusAudience: [B], statusMentions: B })))
})

test('a numeric statusMentions refuses structured', async () => {
	assertInvalidInput(await run((s) => s.send('status@broadcast', { text: 'x' }, { statusAudience: [B], statusMentions: 42 })))
})

test('an object statusMentions refuses structured', async () => {
	assertInvalidInput(await run((s) => s.send('status@broadcast', { text: 'x' }, { statusAudience: [B], statusMentions: { 0: B } })))
})

test('a statusMentions array with an empty entry refuses structured', async () => {
	assertInvalidInput(await run((s) => s.send('status@broadcast', { text: 'x' }, { statusAudience: [B], statusMentions: [B, ''] })))
})

test('a statusMentions array past the cap refuses structured', async () => {
	const many = Array.from({ length: 257 }, (_, i) => `628${100000 + i}@s.whatsapp.net`)
	assertInvalidInput(await run((s) => s.send('status@broadcast', { text: 'x' }, { statusAudience: [B], statusMentions: many })))
})

test('a non-array statusMentions on a DM target refuses structured', async () => {
	assertInvalidInput(await run((s) => s.send(B, { text: 'x' }, { statusMentions: B })))
})
