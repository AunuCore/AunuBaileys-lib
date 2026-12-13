// Fix 3.0.21 regression tests — HB-1038 addendum 4: a bot-only
// stanza whose secret was transiently absent (or whose payload
// failed to open) fell through to the no-enc-node return with the
// core ack intact, so the server never redelivered and the payload
// was lost permanently. The signal+bot twin withholds its receipt
// for exactly this case. A configured-but-unavailable secret (or a
// failed open) now declines the ack; a host that never configured a
// secret keeps the no-enc-node verdict.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { ACK_DECLINED } from '../dist/esm/client/index.js'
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
	const ev = { decryptFail: [], metaAi: [] }
	bus.on('messages.decrypt-failure', (event) => ev.decryptFail.push(event))
	bus.on('messages.meta-ai', (event) => ev.metaAi.push(event))
	const service = new MessagesService(port, bus, {
		sleep: async () => {},
		store: new MemoryMessageStore(),
		...(opts.serviceOptions ?? {})
	})
	service.start()
	return { port, ev, service }
}

const botOnlyNode = (id) => ({
	tag: 'message',
	attrs: { from: PEER, id },
	content: [{ tag: 'msmsg', attrs: {}, content: botPayload(id) }]
})

test('HB-1038 add. 4: a transiently absent secret declines the ack and the redelivery recovers', async () => {
	let secretAvailable = false
	const s = makeService({ serviceOptions: { botMessageSecret: () => (secretAvailable ? BOT_SECRET : undefined) } })
	const [settled] = s.port.inject(botOnlyNode('B1'))
	assert.equal(await settled, ACK_DECLINED, 'secret-absent bot-only stanza declines the core ack')
	assert.equal(s.ev.metaAi.length, 0)
	secretAvailable = true
	s.port.inject(botOnlyNode('B1'))
	await settle()
	assert.equal(s.ev.metaAi.length, 1, 'the redelivery opens the payload once the secret lands')
	s.service.dispose()
})

test('HB-1038 add. 4: a payload that fails to open declines the ack instead of being acked away', async () => {
	const wrongSecret = new Uint8Array(32).fill(8)
	const s = makeService({ serviceOptions: { botMessageSecret: () => wrongSecret } })
	const [settled] = s.port.inject(botOnlyNode('B2'))
	assert.equal(await settled, ACK_DECLINED, 'failed-open bot-only stanza declines the core ack')
	assert.equal(s.ev.metaAi.length, 0)
	s.service.dispose()
})

test('HB-1038 add. 4 control: an unconfigured host keeps the no-enc-node verdict and the ack', async () => {
	const s = makeService()
	const [settled] = s.port.inject(botOnlyNode('B3'))
	const ackValue = await settled
	assert.notEqual(ackValue, ACK_DECLINED, 'no secret configured: the stanza is not this service to open')
	assert.ok(
		s.ev.decryptFail.some((event) => event.code === 'messages/no-enc-node'),
		'the no-enc-node verdict stands'
	)
	s.service.dispose()
})
