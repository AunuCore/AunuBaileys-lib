// fix310-1712-split-payment-participant-domain.test.mjs —
// HB-953 addendum 11 (fix1712): splitPaymentUpdate's
// participantJid was encoded as a free string, so a
// group address or a non-address ghost participant
// committed as a success no peer could resolve. A
// present participantJid now takes the digit user
// address domain every other participant field takes.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { KernelError } from '../dist/esm/kernel/errors.js'
import { buildOutgoing } from '../dist/esm/services/content.js'
import { buildMessageProto, parseMessageProto } from '../dist/esm/services/message-proto.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'

const SELF = '628111@s.whatsapp.net'
const B = '628222@s.whatsapp.net'
const C = '628333@s.whatsapp.net'
const GROUP = '120363000001@g.us'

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
	service.dispose()
	return { err, frames }
}

test('the encoder refuses a group participantJid', () => {
	assert.throws(
		() => buildMessageProto({ splitPaymentUpdate: { splitId: 'split-1', participantJid: GROUP } }),
		(err) => err instanceof KernelError && err.code === 'content/invalid-message-key'
	)
})

test('the encoder refuses a ghost participantJid', () => {
	assert.throws(
		() => buildMessageProto({ splitPaymentUpdate: { splitId: 'split-1', participantJid: 'bukan-alamat' } }),
		(err) => err instanceof KernelError && err.code === 'content/invalid-message-key'
	)
})

test('the encoder refuses an empty participantJid', () => {
	assert.throws(
		() => buildMessageProto({ splitPaymentUpdate: { splitId: 'split-1', participantJid: '' } }),
		(err) => err instanceof KernelError && err.code === 'content/invalid-message-key'
	)
})

test('control: the encoder round-trips a user participantJid', () => {
	const proto = buildMessageProto({ splitPaymentUpdate: { splitId: 'split-1', participantJid: C } })
	assert.equal(parseMessageProto(proto)?.content?.splitPaymentUpdate?.participantJid, C)
})

test('control: the encoder accepts an absent participantJid', () => {
	const proto = buildMessageProto({ splitPaymentUpdate: { splitId: 'split-1' } })
	assert.equal(parseMessageProto(proto)?.content?.splitPaymentUpdate?.participantJid, undefined)
})

test('a group participantJid refuses structured through send', async () => {
	const { err, frames } = await run((s) => s.send(B, { splitPaymentUpdate: { splitId: 'split-1', participantJid: GROUP } }))
	assert.ok(err instanceof KernelError, `structured verdict (got ${err?.constructor?.name})`)
	assert.equal(err.code, 'content/invalid-message-key')
	assert.equal(frames, 0)
})

test('control: a user participantJid sends', async () => {
	const { err, frames } = await run((s) => s.send(B, { splitPaymentUpdate: { splitId: 'split-1', participantJid: C } }))
	assert.equal(err, undefined)
	assert.ok(frames > 0)
})
