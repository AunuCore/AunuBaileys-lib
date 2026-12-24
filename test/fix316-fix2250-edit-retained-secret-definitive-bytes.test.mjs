// fix2250 (HB-795 addendum 154): retained secret bytes
// carrying the definitive failure fields from
// loadMessageSecret still opened an encrypted edit and
// emitted messages.update although the secret read stated
// failure. They now answer unavailable, exactly like a
// non-bytes answer. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { SignalError } from '../dist/esm/kernel/errors.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'
import { createCipheriv } from 'node:crypto'

import { deriveMessageEditKey } from '../dist/esm/services/message-edit.js'

const SELF = '628111@s.whatsapp.net'
const SELF_D1 = '628111:1@s.whatsapp.net'
const PEER = '628222@s.whatsapp.net'
const PEER_D1 = '628222:1@s.whatsapp.net'
const PEER2 = '628333@s.whatsapp.net'
const GROUP = '120363000001@g.us'
const settle = (ms = 120) => new Promise((resolve) => setTimeout(resolve, ms))
const withFields = (value, fields) => Object.assign(value, fields)
const beBytes = (value, length) => {
	const bytes = Buffer.alloc(length)
	bytes.writeUIntBE(value, 0, length)
	return new Uint8Array(bytes)
}

const makeRig = ({ signal: signalPatch = {}, port: portPatch = {}, options = {} } = {}) => {
	const state = { injections: 0, bundleProcessed: false, failEncrypt: false, resets: 0, encryptSlots: [], sessionReg: undefined }
	const signal = {
		encryptForPeer: async (peerId) => {
			state.encryptSlots.push(peerId)
			if (state.failEncrypt && !state.bundleProcessed) throw new SignalError('no-session', 'no session for slot')
			return { kind: 'msg', body: new Uint8Array([1]) }
		},
		encryptForGroup: async () => new Uint8Array([1]),
		createGroupSession: async () => ({ keyId: 1, distributionMessage: new Uint8Array([1]) }),
		rotateGroupSession: async () => ({ keyId: 2, distributionMessage: new Uint8Array([2]) }),
		processPeerBundle: async () => {
			state.injections += 1
			state.bundleProcessed = true
		},
		decryptFromPeer: async () => buildMessageProto({ text: 'hi' }),
		decryptFromGroup: async () => buildMessageProto({ text: 'hi' }),
		processGroupDistribution: async () => {},
		resetPeer: async () => { state.resets += 1 },
		ownPreKeyBundle: async () => ({}),
		identityKeyPair: async () => ({}),
		registrationId: async () => 4242,
		peerSessionInfo: async () => (state.sessionReg === undefined ? undefined : { registrationId: state.sessionReg }),
		loadMessageSecret: async () => undefined,
		loadGroupSenderKeyHolders: async () => undefined,
		saveGroupSenderKeyHolders: async () => {},
		...signalPatch
	}
	const sent = []
	const handlers = new Map()
	const bus = new TypedBus()
	const events = []
	for (const name of ['messages.upsert', 'messages.update', 'messages.meta-ai', 'messages.decrypt-failure', 'messages.retry-not-found', 'messages.send-rejected', 'messages.dead-letter']) {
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
		query: async () => ({ tag: 'iq', attrs: { type: 'result' }, content: [] }),
		...portPatch
	}
	const store = new MemoryMessageStore()
	const service = new MessagesService(port, bus, {
		sleep: async () => {},
		store,
		groupParticipants: async () => [PEER],
		...options
	})
	service.start()
	const inject = (node) => {
		for (const handler of [...(handlers.get(node.tag) ?? [])]) handler(node)
	}
	const frames = () => sent.filter((node) => node.tag === 'message')
	const receipts = () => sent.filter((node) => node.tag === 'receipt')
	const named = (name) => events.filter((event) => event.name === name)
	return { service, sent, state, events, inject, frames, receipts, named, store }
}

const ORIGINAL_ID = 'ORIG2250'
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
	const rig = makeRig({
		signal: {
			decryptFromPeer: async () => addonProtoBytes(),
			loadMessageSecret: async () => loadAnswer()
		}
	})
	rig.store.upsert(PEER, {
		id: ORIGINAL_ID,
		chatId: PEER,
		from: PEER,
		fromMe: false,
		content: { text: 'pesan asli' },
		timestamp: 1_700_000_000_000
	})
	rig.inject({
		tag: 'message',
		attrs: { from: PEER, id: 'EDIT2250', type: 'text', t: '1700000000' },
		content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: new Uint8Array([1]) }]
	})
	await settle()
	return rig
}

test('fix2250 control: a lawful retained secret opens the edit', async () => {
	const rig = await run(() => new Uint8Array(SECRET))
	try {
		assert.equal(rig.named('messages.update').length, 1)
		assert.equal(rig.named('messages.decrypt-failure').length, 0)
	} finally {
		rig.service.dispose()
	}
})

for (const [label, answer] of [
	['secret bytes with an error field', () => withFields(new Uint8Array(SECRET), { error: 'secret read failed' })],
	['secret bytes with acknowledged false', () => withFields(new Uint8Array(SECRET), { acknowledged: false })],
	['an undefined answer (contrast)', () => undefined],
	['an error-only record (contrast)', () => ({ error: 'secret read failed' })]
]) {
	test(`fix2250: ${label} opens no edit`, async () => {
		const rig = await run(answer)
		try {
			assert.equal(rig.named('messages.update').length, 0)
			assert.ok(rig.named('messages.decrypt-failure').length >= 1)
			assert.equal(rig.receipts().length, 1)
		} finally {
			rig.service.dispose()
		}
	})
}
