// fix310-1711-sticker-pack-keyless-blob.test.mjs —
// HB-973 addendum 5 (fix1711): a stickerPack carrying
// a downloadable blob (directPath) with neither a
// 32-byte mediaKey nor the plaintext hash pair passed
// the media gate — the pack kind was unreachable
// there — and committed as a success no peer could
// decrypt. A pack with a directPath now takes the
// same slot verdict; a metadata-only pack still sends.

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

const assertRefused = ({ err, frames, dead }) => {
	assert.ok(err instanceof KernelError, `structured verdict (got ${err?.constructor?.name})`)
	assert.equal(err.code, 'messages/invalid-input')
	assert.equal(frames, 0)
	assert.equal(dead, 0)
}
const assertSent = ({ err, frames }) => {
	assert.equal(err, undefined)
	assert.ok(frames > 0)
}

const shaA = new Uint8Array(32).fill(5)
const shaB = new Uint8Array(32).fill(6)
const packBase = { stickerPackId: 'pack-1', name: 'Pack', publisher: 'Aunu', stickers: [{ fileName: 'a.webp' }] }

test('control: a keyless non-plaintext image refuses', async () => {
	assertRefused(
		await run((s) => s.send(B, { image: { url: 'https://mmg.whatsapp.net/mms/image/x', mimetype: 'image/jpeg', fileSha256: shaA, fileEncSha256: shaB } }))
	)
})

test('a keyless non-plaintext stickerPack blob refuses', async () => {
	assertRefused(await run((s) => s.send(B, { stickerPack: { ...packBase, directPath: '/v/pack', fileSha256: shaA, fileEncSha256: shaB } })))
})

test('a stickerPack blob with a short mediaKey refuses', async () => {
	assertRefused(
		await run((s) =>
			s.send(B, { stickerPack: { ...packBase, directPath: '/v/pack', fileSha256: shaA, fileEncSha256: shaB, mediaKey: new Uint8Array(31).fill(7) } })
		)
	)
})

test('a keyless stickerPack blob inside a forward refuses', async () => {
	assertRefused(
		await run((s) =>
			s.send(B, { forward: { content: { stickerPack: { ...packBase, directPath: '/v/pack', fileSha256: shaA, fileEncSha256: shaB } } } })
		)
	)
})

test('control: a keyed stickerPack blob sends', async () => {
	assertSent(
		await run((s) =>
			s.send(B, { stickerPack: { ...packBase, directPath: '/v/pack', fileSha256: shaA, fileEncSha256: shaB, mediaKey: new Uint8Array(32).fill(7) } })
		)
	)
})

test('control: a plaintext-hash stickerPack blob sends', async () => {
	assertSent(await run((s) => s.send(B, { stickerPack: { ...packBase, directPath: '/v/pack', fileSha256: shaA, fileEncSha256: shaA } })))
})

test('control: a metadata-only stickerPack sends', async () => {
	assertSent(await run((s) => s.send(B, { stickerPack: { ...packBase } })))
})
