// fix310-1710-status-key-target-binding.test.mjs —
// HB-914 addendum 20 (fix1710): three status key kinds
// (statusNotification's two keys, statusQuoted's
// originalStatusId, statusStickerInteraction's key)
// were never collected by the target-binding walk, so
// a key naming a third party's status or a group chat
// committed as a false success to any target. The
// walk now collects all four fields under the
// status-reaction binding pattern.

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

const assertRefused = ({ err, frames }) => {
	assert.ok(err instanceof KernelError, `structured verdict (got ${err?.constructor?.name})`)
	assert.equal(err.code, 'messages/invalid-input')
	assert.equal(frames, 0)
}
const assertSent = ({ err, frames }) => {
	assert.equal(err, undefined)
	assert.ok(frames > 0)
}

test('control: a foreign-chat reaction refuses, an own-chat reaction sends', async () => {
	assertRefused(await run((s) => s.send(B, { reaction: { key: { chat: C, id: 'X1' }, text: 'ok' } })))
	assertSent(await run((s) => s.send(B, { reaction: { key: { chat: B, id: 'X1' }, text: 'ok' } })))
})

test('a statusStickerInteraction naming a third party status refuses', async () => {
	assertRefused(
		await run((s) =>
			s.send(B, { statusStickerInteraction: { key: { chat: 'status@broadcast', id: 'S1', participant: C }, stickerKey: 'stk-1', type: 1 } })
		)
	)
})

test('control: a statusStickerInteraction naming the target status sends', async () => {
	assertSent(
		await run((s) =>
			s.send(B, { statusStickerInteraction: { key: { chat: 'status@broadcast', id: 'S1', participant: B }, stickerKey: 'stk-1', type: 1 } })
		)
	)
})

test('a statusStickerInteraction keyed to a foreign chat refuses', async () => {
	assertRefused(await run((s) => s.send(B, { statusStickerInteraction: { key: { chat: C, id: 'S1' }, stickerKey: 'stk-1', type: 1 } })))
})

test('a statusNotification with a group original key refuses', async () => {
	assertRefused(
		await run((s) => s.send(B, { statusNotification: { originalMessageKey: { chat: GROUP, id: 'G1', participant: C }, type: 2 } }))
	)
})

test('a statusNotification with a third-party response key refuses', async () => {
	assertRefused(
		await run((s) =>
			s.send(B, { statusNotification: { responseMessageKey: { chat: 'status@broadcast', id: 'S3', participant: C }, type: 2 } })
		)
	)
})

test('control: a statusNotification naming the target status sends', async () => {
	assertSent(
		await run((s) =>
			s.send(B, { statusNotification: { originalMessageKey: { chat: 'status@broadcast', id: 'S3', participant: B }, type: 2 } })
		)
	)
})

test('a statusQuoted naming a third party status refuses', async () => {
	assertRefused(
		await run((s) =>
			s.send(B, { statusQuoted: { type: 1, text: 'jawaban', originalStatusId: { chat: 'status@broadcast', id: 'S2', participant: C } } })
		)
	)
})

test('control: a statusQuoted naming the target status sends', async () => {
	assertSent(
		await run((s) =>
			s.send(B, { statusQuoted: { type: 1, text: 'jawaban', originalStatusId: { chat: 'status@broadcast', id: 'S2', participant: B } } })
		)
	)
})
