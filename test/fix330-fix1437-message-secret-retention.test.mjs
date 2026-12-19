// fix1437 (HB-795 addendum 91): message secrets lived
// only on the message record — an edit add-on whose
// original record had lost (or never carried) its secret
// could not open, revokes left the proof surface behind,
// and nothing expired. Retention now captures every
// committed stamped secret into the signal store (status
// surfaces expire at 24h), a bound revoke forgets it, and
// the edit lookup walks candidate address forms, both
// sender perspectives, and the retained store. Fully
// offline.

import assert from 'node:assert/strict'
import { createCipheriv } from 'node:crypto'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { InMemorySignalStore } from '../dist/esm/signal/memory-store.js'
import { deriveMessageEditKey } from '../dist/esm/services/message-edit.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'

const SELF = '628111@s.whatsapp.net'
const EDITOR = '628222@s.whatsapp.net'
const ORIGINAL_ID = 'ORIG1437'
const SECRET = new Uint8Array(32).fill(0x42)
const IV = new Uint8Array(12).fill(3)
const settle = () => new Promise((resolve) => setTimeout(resolve, 40))
const waitFor = async (predicate, label) => {
	for (let i = 0; i < 100; i += 1) {
		if (predicate()) return
		await new Promise((resolve) => setTimeout(resolve, 10))
	}

	throw new Error(`timed out waiting for ${label}`)
}

test('fix1437: the memory store enforces secret expiry and refuses a malformed stamp', async () => {
	const store = new InMemorySignalStore()
	await store.saveMessageSecret('628222@s.whatsapp.net', 'M1', SECRET, Date.now() - 1000)
	assert.equal(await store.loadMessageSecret('628222@s.whatsapp.net', 'M1'), undefined, 'an expired secret is not handed back')
	assert.deepEqual(await store.listIds('message-secret'), [], 'the expired record is dropped')

	await store.saveMessageSecret('628222@s.whatsapp.net', 'M2', SECRET, Date.now() + 60_000)
	assert.deepEqual(await store.loadMessageSecret('628222@s.whatsapp.net', 'M2'), SECRET)
	await store.saveMessageSecret('628222@s.whatsapp.net', 'M3', SECRET)
	assert.deepEqual(await store.loadMessageSecret('628222@s.whatsapp.net', 'M3'), SECRET, 'no expiry stated = retained')
	await assert.rejects(store.saveMessageSecret('628222@s.whatsapp.net', 'M4', SECRET, 1.5), /expiresAtMs/)
	await assert.rejects(store.saveMessageSecret('628222@s.whatsapp.net', 'M4', SECRET, -5), /expiresAtMs/)
})

const pub33 = (fill) => {
	const out = new Uint8Array(33)
	out[0] = 5
	out.fill(fill, 1)
	return out
}

class StubSignal {
	constructor() {
		this.decryptBehavior = undefined
		this.remembered = []
		this.forgotten = []
		this.retained = new Map()
	}

	async resetPeer() {}

	async peerSessionInfo() {
		return undefined
	}

	async encryptForPeer(_peerId, plaintext) {
		return { kind: 'msg', body: plaintext }
	}

	async decryptFromPeer(_peerId, _kind, body) {
		return this.decryptBehavior !== undefined ? this.decryptBehavior(body) : buildMessageProto({ text: 'balasan' })
	}

	async processPeerBundle() {}

	async ownPreKeyBundle() {
		return {
			signedPreKey: { keyId: 1, keyPair: { publicKey: pub33(7), privateKey: new Uint8Array(32).fill(8) }, signature: new Uint8Array(64).fill(9) },
			preKeys: [{ keyId: 2, keyPair: { publicKey: pub33(10), privateKey: new Uint8Array(32).fill(11) } }]
		}
	}

	async identityKeyPair() {
		return { publicKey: pub33(12), privateKey: new Uint8Array(32).fill(13) }
	}

	async registrationId() {
		return 4242
	}

	async createGroupSession() {
		return { distributionMessage: new Uint8Array([1]), keyId: 1 }
	}

	async processGroupDistribution() {}

	async encryptForGroup(_groupId, plaintext) {
		return plaintext
	}

	async decryptFromGroup() {
		return buildMessageProto({ text: 'grup' })
	}

	async rememberMessageSecret(chatId, messageId, secret, expiresAtMs) {
		this.remembered.push({ chatId, messageId, secret: new Uint8Array(secret), expiresAtMs })
		this.retained.set(`${chatId}:${messageId}`, new Uint8Array(secret))
	}

	async loadMessageSecret(chatId, messageId) {
		return this.retained.get(`${chatId}:${messageId}`)
	}

	async forgetMessageSecret(chatId, messageId) {
		this.forgotten.push({ chatId, messageId })
		this.retained.delete(`${chatId}:${messageId}`)
	}
}

const makeService = (store = new MemoryMessageStore()) => {
	const signal = new StubSignal()
	const handlers = new Map()
	const port = {
		signal,
		identity: new IdentityMap(),
		sendNode: () => {},
		onNode: (tag, handler) => {
			if (!handlers.has(tag)) handlers.set(tag, new Set())
			handlers.get(tag).add(handler)
			return () => handlers.get(tag).delete(handler)
		},
		query: async () => ({ tag: 'iq', attrs: { type: 'result' }, content: [] }),
		creds: () => ({ me: { id: SELF } })
	}
	const bus = new TypedBus()
	const events = { updates: [], deletes: [] }
	bus.on('messages.update', (event) => events.updates.push(event))
	bus.on('messages.delete', (event) => events.deletes.push(event))
	const service = new MessagesService(port, bus, { store, sleep: async () => {}, now: () => 1_700_000_000_000 })
	service.start()
	const inject = async (node) => {
		let result
		for (const handler of [...(handlers.get(node.tag) ?? [])]) result = await handler(node)
		return result
	}
	return { signal, events, service, store, inject }
}

const msgNode = (from, id) => ({
	tag: 'message',
	attrs: { from, id, type: 'text', t: '1700000000' },
	content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: new Uint8Array([1]) }]
})

const encryptReplacement = (secret, text) => {
	const key = deriveMessageEditKey(secret, ORIGINAL_ID, EDITOR, EDITOR)
	const cipher = createCipheriv('aes-256-gcm', Buffer.from(key), Buffer.from(IV))
	const body = Buffer.concat([cipher.update(Buffer.from(buildMessageProto({ text }))), cipher.final()])
	return new Uint8Array(Buffer.concat([body, cipher.getAuthTag()]))
}

const addonProtoBytes = (secret) =>
	buildMessageProto({
		secretEncryptedMessage: {
			targetMessageKey: { chat: EDITOR, id: ORIGINAL_ID },
			encPayload: encryptReplacement(secret, 'isi hasil edit'),
			encIv: IV,
			secretEncType: 2
		}
	})

test('fix1437: a committed stamped message retains its secret; a bound revoke forgets it', async () => {
	const { signal, events, service, store, inject } = makeService()
	try {
		store.upsert(EDITOR, {
			id: ORIGINAL_ID,
			chatId: EDITOR,
			from: EDITOR,
			fromMe: false,
			content: { text: 'pesan asli' },
			timestamp: 1_700_000_000_000
		})
		signal.decryptBehavior = () => buildMessageProto({ text: 'bercap' }, { messageSecret: SECRET })
		await inject(msgNode(EDITOR, 'STAMP1'))
		await waitFor(() => signal.remembered.length >= 1, 'secret retained')
		assert.deepEqual(signal.remembered[0], { chatId: EDITOR, messageId: 'STAMP1', secret: SECRET, expiresAtMs: undefined })

		signal.decryptBehavior = () =>
			buildMessageProto({ delete: { key: { chat: EDITOR, id: ORIGINAL_ID, fromMe: false } } })
		await inject(msgNode(EDITOR, 'DEL1'))
		await waitFor(() => events.deletes.length === 1, 'delete emitted')
		await settle()
		assert.ok(
			signal.forgotten.some((entry) => entry.chatId === EDITOR && entry.messageId === ORIGINAL_ID),
			'the bound revoke forgets the target secret'
		)
	} finally {
		service.dispose()
	}
})

test('fix1437: the edit lookup opens from the retained secret when the record carries none', async () => {
	const { signal, events, service, store, inject } = makeService()
	try {
		// The original record has NO messageSecret; only the
		// retained store holds it (the pre-fix lookup read
		// the record alone and the GCM open failed).
		store.upsert(EDITOR, {
			id: ORIGINAL_ID,
			chatId: EDITOR,
			from: EDITOR,
			fromMe: false,
			content: { text: 'pesan asli' },
			timestamp: 1_700_000_000_000
		})
		signal.retained.set(`${EDITOR}:${ORIGINAL_ID}`, new Uint8Array(SECRET))
		signal.decryptBehavior = () => addonProtoBytes(SECRET)
		await inject(msgNode(EDITOR, 'EDIT1437'))
		await waitFor(() => events.updates.length === 1, 'messages.update emitted')
		assert.deepEqual(events.updates[0]?.updates?.[0]?.message, { text: 'isi hasil edit' })
	} finally {
		service.dispose()
	}
})
