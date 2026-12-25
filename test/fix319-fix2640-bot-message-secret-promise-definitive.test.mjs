// fix2640 (HB-1038 addendum 23): a lawful bot secret inside
// a botMessageSecret Promise carrying definitive failure
// fields opened the msmsg payload although the resolver
// stated the secret read failed. The Promise is judged
// before adoption, so it answers unavailable, exactly like
// an error-only answer. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { encryptMsmsgBotMessage } from '../dist/esm/services/meta-ai.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'

const SELF = '628111@s.whatsapp.net'
const PEER = '628222@s.whatsapp.net'

const DEFINITIVE = [{ error: 'refused' }, { acknowledged: false }, { errors: ['refused'] }]
const LAWFUL = [{ error: 0 }, { error: '' }, { errors: [] }, { acknowledged: true }]
const markedPromise = (value, fields) => Object.assign(Promise.resolve(value), fields)
const settle = (ms = 120) => new Promise((resolve) => setTimeout(resolve, ms))

const botSecret = new Uint8Array(32).fill(7)
const botNode = (id) => ({
	tag: 'message',
	attrs: { from: PEER, id, type: 'text' },
	content: [{
		tag: 'msmsg',
		attrs: {},
		content: encryptMsmsgBotMessage({
			plaintext: buildMessageProto({ text: 'bot says hi' }),
			secret: botSecret,
			iv: new Uint8Array(12).fill(3),
			messageId: id,
			targetJid: SELF
		})
	}]
})

const run = async (botMessageSecret) => {
	const signal = {
		encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([1]) }),
		encryptForGroup: async () => new Uint8Array([1]),
		createGroupSession: async () => ({ keyId: 1, distributionMessage: new Uint8Array([1]) }),
		rotateGroupSession: async () => ({ keyId: 2, distributionMessage: new Uint8Array([2]) }),
		processPeerBundle: async () => {},
		decryptFromPeer: async () => buildMessageProto({ text: 'hi' }),
		decryptFromGroup: async () => buildMessageProto({ text: 'hi' }),
		processGroupDistribution: async () => {},
		resetPeer: async () => {},
		ownPreKeyBundle: async () => ({}),
		identityKeyPair: async () => ({}),
		registrationId: async () => 4242,
		peerSessionInfo: async () => undefined
	}
	const sent = []
	const handlers = new Map()
	const bus = new TypedBus()
	const events = []
	for (const name of ['messages.meta-ai', 'messages.decrypt-failure']) {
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
	const service = new MessagesService(port, bus, {
		sleep: async () => {},
		store: new MemoryMessageStore(),
		botMessageSecret
	})
	service.start()
	try {
		for (const handler of [...(handlers.get('message') ?? [])]) handler(botNode('BOT2640'))
		await settle()
		return {
			sent,
			named: (name) => events.filter((event) => event.name === name),
			receipts: sent.filter((node) => node.tag === 'receipt')
		}
	} finally {
		service.dispose()
	}
}

test('fix2640 control: a lawful secret Promise with empty refusal fields opens the payload', async () => {
	for (const fields of LAWFUL) {
		const rig = await run(() => markedPromise(new Uint8Array(botSecret), fields))
		assert.equal(rig.named('messages.meta-ai').length, 1, JSON.stringify(fields))
		assert.equal(rig.named('messages.decrypt-failure').length, 0)
		assert.equal(rig.receipts.length, 1)
	}
})

test('fix2640: a definitive secret Promise opens nothing', async () => {
	for (const fields of DEFINITIVE) {
		const rig = await run(() => markedPromise(new Uint8Array(botSecret), fields))
		assert.equal(rig.named('messages.meta-ai').length, 0, JSON.stringify(fields))
		assert.equal(rig.receipts.length, 0)
	}
})

test('fix2640 contrast: an error-only secret answer keeps the unopened verdict', async () => {
	const rig = await run(async () => ({ error: 'refused' }))
	assert.equal(rig.named('messages.meta-ai').length, 0)
	assert.equal(rig.receipts.length, 0)
})
