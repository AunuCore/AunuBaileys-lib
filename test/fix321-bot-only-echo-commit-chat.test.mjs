// Fix 3.0.21 regression tests — HB-684 addendum 5: an own-device
// bot-only echo committed under our own JID chat instead of the
// recipient chat the stanza names. The bot-only branch used the raw
// chatId for its dedup keys, durable lookup and marker upsert, never
// the commitChatId the signal path uses. It now commits where the
// signal echo commits.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { encryptMsmsgBotMessage } from '../dist/esm/services/meta-ai.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'

const SELF = '628111@s.whatsapp.net'
const PEER = '628222@s.whatsapp.net'
const BOT_SECRET = new Uint8Array(32).fill(7)

const settle = (ms = 60) => new Promise((resolve) => setTimeout(resolve, ms))

const pub = (fill) => {
	const out = new Uint8Array(33)
	out[0] = 5
	out.fill(fill, 1)
	return out
}
const goodBundle = () => ({
	signedPreKey: { keyId: 1, keyPair: { publicKey: pub(7) }, signature: new Uint8Array(64).fill(9) },
	preKeys: [{ keyId: 2, keyPair: { publicKey: pub(10) } }]
})

const botPayload = (id) =>
	encryptMsmsgBotMessage({
		plaintext: buildMessageProto({ text: 'bot says hi' }),
		secret: BOT_SECRET,
		iv: new Uint8Array(12).fill(3),
		messageId: id,
		targetJid: SELF
	})

const makeService = (opts = {}) => {
	const plaintext = buildMessageProto({ text: 'hi' })
	const signal = {
		encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([1]) }),
		encryptForGroup: async () => new Uint8Array([1]),
		createGroupSession: async () => ({ keyId: 1, distributionMessage: new Uint8Array([1]) }),
		processPeerBundle: async () => {},
		decryptFromPeer: async () => plaintext,
		decryptFromGroup: async () => plaintext,
		processGroupDistribution: async () => {},
		resetPeer: async () => {},
		ownPreKeyBundle: async () => goodBundle(),
		identityKeyPair: async () => ({ publicKey: pub(12) }),
		registrationId: async () => 4242,
		peerSessionInfo: async () => undefined
	}
	const port = {
		signal,
		identity: new IdentityMap(),
		sent: [],
		handlers: new Map(),
		sendNode(node) {
			this.sent.push(node)
		},
		onNode(tag, handler) {
			if (!this.handlers.has(tag)) {
				this.handlers.set(tag, new Set())
			}

			this.handlers.get(tag).add(handler)
			return () => this.handlers.get(tag).delete(handler)
		},
		creds: () => ({ me: { id: SELF } }),
		inject(node) {
			const results = []
			for (const handler of [...(this.handlers.get(node.tag) ?? [])]) {
				results.push(handler(node))
			}

			return results
		}
	}
	const bus = new TypedBus()
	const store = new MemoryMessageStore()
	const service = new MessagesService(port, bus, {
		sleep: async () => {},
		store,
		...(opts.serviceOptions ?? {})
	})
	service.start()
	return { port, service, store }
}

test('HB-684 add. 5: a bot-only echo commits in the recipient chat, not our own', async () => {
	const s = makeService({ serviceOptions: { botMessageSecret: () => BOT_SECRET } })
	s.port.inject({
		tag: 'message',
		attrs: { from: SELF, id: 'E1', recipient: PEER },
		content: [{ tag: 'msmsg', attrs: {}, content: botPayload('E1') }]
	})
	await settle()
	const inPeerChat = await s.store.get(PEER, 'E1')
	const inSelfChat = await s.store.get(SELF, 'E1')
	assert.ok(inPeerChat !== undefined, 'the echo marker lands in the recipient chat')
	assert.equal(inPeerChat.fromMe, true)
	assert.equal(inPeerChat.chatId, PEER)
	assert.equal(inSelfChat, undefined, 'nothing commits under our own JID chat')
	s.service.dispose()
})

test('HB-684 add. 5 control: a signal echo commits in the recipient chat', async () => {
	const s = makeService()
	s.port.inject({
		tag: 'message',
		attrs: { from: SELF, id: 'E2', recipient: PEER },
		content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: new Uint8Array([9, 9, 9]) }]
	})
	await settle()
	const inPeerChat = await s.store.get(PEER, 'E2')
	assert.ok(inPeerChat !== undefined && inPeerChat.fromMe === true, 'signal echo lands in the peer chat')
	s.service.dispose()
})
