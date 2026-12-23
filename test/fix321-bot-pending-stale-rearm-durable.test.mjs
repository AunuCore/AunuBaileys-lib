// Fix 3.0.21 regression tests — HB-1038 addendum 5: a stale
// retryPendingBotMsmsg frame (dispose+restart landing during the
// flag-clearing upsert) re-armed only the in-memory witness after
// the durable botMsmsgPending flag had already been cleared. A
// process restart then lost both witnesses and the redelivery was
// receipted away as ordinary dedup. The stale re-arm now rewrites
// the durable flag, so the witness survives the restart.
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
const waitFor = async (predicate, label) => {
	for (let i = 0; i < 200; i++) {
		if (predicate()) {
			return
		}

		await settle(10)
	}

	throw new Error(`timed out waiting for ${label}`)
}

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
			return () => { this.handlers.get(tag).delete(handler) } // fix2024: void ack; delete() boolean is a refused primitive ack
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
	const ev = { metaAi: [] }
	bus.on('messages.meta-ai', (event) => ev.metaAi.push(event))
	const service = new MessagesService(port, bus, {
		sleep: async () => {},
		store: opts.store ?? new MemoryMessageStore(),
		...(opts.serviceOptions ?? {})
	})
	service.start()
	return { port, ev, service }
}

const deliveryReceipts = (port) => port.sent.filter((node) => node.tag === 'receipt' && node.attrs?.type === undefined)

const signalBotNode = (id) => ({
	tag: 'message',
	attrs: { from: PEER, id },
	content: [
		{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: new Uint8Array([9, 9, 9]) },
		{ tag: 'msmsg', attrs: {}, content: botPayload(id) }
	]
})

test('HB-1038 add. 5: a stale re-arm rewrites the durable pending flag', async () => {
	const inner = new MemoryMessageStore()
	let gateArmed = false
	let releaseGate
	const clearGate = new Promise((resolve) => {
		releaseGate = resolve
	})
	const store = {
		upsert: async (chatId, message) => {
			if (gateArmed && message.botMsmsgPending === undefined && message.botMsmsg !== true) {
				gateArmed = false
				await clearGate
			}

			return inner.upsert(chatId, message)
		},
		get: (chatId, id) => inner.get(chatId, id),
		getInbound: (chatId, id) => inner.getInbound(chatId, id)
	}
	let secretAvailable = false
	const s = makeService({ store, serviceOptions: { botMessageSecret: () => (secretAvailable ? BOT_SECRET : undefined) } })
	s.port.inject(signalBotNode('P1'))
	await settle()
	const flagged = await inner.getInbound(PEER, 'P1')
	assert.equal(flagged?.botMsmsgPending, true, 'the pending flag stands')
	assert.equal(deliveryReceipts(s.port).length, 0, 'the receipt is withheld')
	secretAvailable = true
	gateArmed = true
	s.port.inject(signalBotNode('P1'))
	await settle(60)
	// Dispose+restart lands while the flag-clearing upsert is gated:
	// the retry frame goes stale after the durable flag was cleared.
	s.service.dispose()
	s.service.start()
	releaseGate()
	await settle(150)
	assert.equal(s.ev.metaAi.length, 0, 'the stale frame announced nothing')
	const rearmed = await inner.getInbound(PEER, 'P1')
	assert.equal(rearmed?.botMsmsgPending, true, 'the stale re-arm rewrote the durable flag')
	s.service.dispose()
	// Process restart: a fresh instance over the same store must
	// still see the pending payload and announce it on redelivery.
	const s2 = makeService({ store, serviceOptions: { botMessageSecret: () => BOT_SECRET } })
	s2.port.inject(signalBotNode('P1'))
	await waitFor(() => s2.ev.metaAi.length === 1, 'restarted instance announces the payload')
	assert.equal(deliveryReceipts(s2.port).length, 1, 'the receipt leaves after the payload lands')
	s2.service.dispose()
})

test('HB-1038 add. 5 control: an uninterrupted retry announces once and receipts', async () => {
	let secretAvailable = false
	const s = makeService({ serviceOptions: { botMessageSecret: () => (secretAvailable ? BOT_SECRET : undefined) } })
	s.port.inject(signalBotNode('P2'))
	await settle()
	secretAvailable = true
	s.port.inject(signalBotNode('P2'))
	await waitFor(() => s.ev.metaAi.length === 1, 'payload announces')
	assert.equal(deliveryReceipts(s.port).length, 1)
	s.service.dispose()
})
