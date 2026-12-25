// fix2639 (HB-795 addendum 173): a lawful retained secret
// inside a loadMessageSecret Promise carrying definitive
// failure fields opened an encrypted edit although the
// provider stated the secret read failed. The Promise is
// judged before adoption, so the secret answers unavailable,
// exactly like an error-only answer. Fully offline.

import assert from 'node:assert/strict'
import { createCipheriv } from 'node:crypto'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { deriveMessageEditKey } from '../dist/esm/services/message-edit.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'

const SELF = '628111@s.whatsapp.net'
const PEER = '628222@s.whatsapp.net'

const DEFINITIVE = [{ error: 'refused' }, { acknowledged: false }, { errors: ['refused'] }]
const LAWFUL = [{ error: 0 }, { error: '' }, { errors: [] }, { acknowledged: true }]
const markedPromise = (value, fields) => Object.assign(Promise.resolve(value), fields)
const settle = (ms = 120) => new Promise((resolve) => setTimeout(resolve, ms))

const ORIGINAL_ID = 'ORIG2639'
const SECRET = new Uint8Array(32).fill(0x42)
const IV = new Uint8Array(12).fill(3)

const addonProtoBytes = () => {
	const key = deriveMessageEditKey(SECRET, ORIGINAL_ID, PEER, PEER)
	const cipher = createCipheriv('aes-256-gcm', Buffer.from(key), Buffer.from(IV))
	const body = Buffer.concat([cipher.update(Buffer.from(buildMessageProto({ text: 'isi hasil edit' }))), cipher.final()])
	return buildMessageProto({
		secretEncryptedMessage: {
			targetMessageKey: { chat: PEER, id: ORIGINAL_ID },
			encPayload: new Uint8Array(Buffer.concat([body, cipher.getAuthTag()])),
			encIv: IV,
			secretEncType: 2
		}
	})
}

const run = async (loadAnswer) => {
	const signal = {
		encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([1]) }),
		encryptForGroup: async () => new Uint8Array([1]),
		createGroupSession: async () => ({ keyId: 1, distributionMessage: new Uint8Array([1]) }),
		rotateGroupSession: async () => ({ keyId: 2, distributionMessage: new Uint8Array([2]) }),
		processPeerBundle: async () => {},
		decryptFromPeer: async () => addonProtoBytes(),
		decryptFromGroup: async () => buildMessageProto({ text: 'hi' }),
		processGroupDistribution: async () => {},
		resetPeer: async () => {},
		ownPreKeyBundle: async () => ({}),
		identityKeyPair: async () => ({}),
		registrationId: async () => 4242,
		peerSessionInfo: async () => undefined,
		loadMessageSecret: () => loadAnswer()
	}
	const sent = []
	const handlers = new Map()
	const bus = new TypedBus()
	const events = []
	for (const name of ['messages.update', 'messages.decrypt-failure']) {
		bus.on(name, (payload) => events.push({ name, payload }))
	}
	const port = {
		signal,
		identity: new IdentityMap(),
		sendNode: (node) => { sent.push(node) },
		sendNodeTracked: async (node) => { sent.push(node) },
		creds: () => ({ me: { id: SELF } }),
		onNode: (tag, handler) => {
			if (!handlers.has(tag)) handlers.set(tag, new Set())
			handlers.get(tag).add(handler)
			return () => handlers.get(tag).delete(handler)
		},
		query: async () => ({ tag: 'iq', attrs: { type: 'result' }, content: [] })
	}
	const store = new MemoryMessageStore()
	const service = new MessagesService(port, bus, { sleep: async () => {}, store })
	service.start()
	try {
		store.upsert(PEER, {
			id: ORIGINAL_ID,
			chatId: PEER,
			from: PEER,
			fromMe: false,
			content: { text: 'pesan asli' },
			timestamp: 1_700_000_000_000
		})
		const node = {
			tag: 'message',
			attrs: { from: PEER, id: 'EDIT2639', type: 'text', t: '1700000000' },
			content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: new Uint8Array([1]) }]
		}
		for (const handler of [...(handlers.get('message') ?? [])]) handler(node)
		await settle()
		return { sent, named: (name) => events.filter((event) => event.name === name) }
	} finally {
		service.dispose()
	}
}

test('fix2639 control: a lawful secret Promise with empty refusal fields opens the edit', async () => {
	for (const fields of LAWFUL) {
		const rig = await run(() => markedPromise(new Uint8Array(SECRET), fields))
		assert.equal(rig.named('messages.update').length, 1, JSON.stringify(fields))
		assert.equal(rig.named('messages.decrypt-failure').length, 0)
	}
})

test('fix2639: a definitive secret Promise opens no edit', async () => {
	for (const fields of DEFINITIVE) {
		const rig = await run(() => markedPromise(new Uint8Array(SECRET), fields))
		assert.equal(rig.named('messages.update').length, 0, JSON.stringify(fields))
		assert.ok(rig.named('messages.decrypt-failure').length >= 1)
	}
})

test('fix2639 contrast: an error-only secret answer keeps the no-edit verdict', async () => {
	const rig = await run(async () => ({ error: 'refused' }))
	assert.equal(rig.named('messages.update').length, 0)
	assert.ok(rig.named('messages.decrypt-failure').length >= 1)
})
