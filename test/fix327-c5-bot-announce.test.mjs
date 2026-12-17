// fix327-c5-bot-announce.test.mjs — batch 3.0.27 cluster
// C5-recv: HB-1038 add.11 (bot-only failed-open cap must
// survive a restart) and HB-698 add.48 (clearAnnouncePending
// must not clear another sender's record).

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
const WRONG_SECRET = new Uint8Array(32).fill(8)
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const pub = (fill) => {
	const out = new Uint8Array(33)
	out[0] = 5
	out.fill(fill, 1)
	return out
}
const botPayload = (id) =>
	encryptMsmsgBotMessage({
		plaintext: buildMessageProto({ text: 'bot says hi' }),
		secret: BOT_SECRET,
		iv: new Uint8Array(12).fill(3),
		messageId: id,
		targetJid: SELF
	})
const botOnlyNode = (id) => ({
	tag: 'message',
	attrs: { from: PEER, id },
	content: [{ tag: 'msmsg', attrs: {}, content: botPayload(id) }]
})
const encNode = (from, id) => ({
	tag: 'message',
	attrs: { from, id },
	content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: new Uint8Array([9, 9, 9]) }]
})

const makeService = (opts = {}) => {
	const signal = {
		encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([1]) }),
		encryptForGroup: async () => new Uint8Array([1]),
		createGroupSession: async () => ({ keyId: 1, distributionMessage: new Uint8Array([1]) }),
		processPeerBundle: async () => {},
		decryptFromPeer: async () => buildMessageProto({ text: 'hi' }),
		decryptFromGroup: async () => buildMessageProto({ text: 'hi' }),
		processGroupDistribution: async () => {},
		resetPeer: async () => {},
		ownPreKeyBundle: async () => ({
			signedPreKey: { keyId: 1, keyPair: { publicKey: pub(7) }, signature: new Uint8Array(64).fill(9) },
			preKeys: [{ keyId: 2, keyPair: { publicKey: pub(10) } }]
		}),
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
	const ev = { decryptFail: [], deadLetter: [], upserts: [] }
	bus.on('messages.decrypt-failure', (event) => ev.decryptFail.push(event))
	bus.on('messages.dead-letter', (event) => ev.deadLetter.push(event))
	bus.on('messages.upsert', (event) => ev.upserts.push(event.message))
	const service = new MessagesService(port, bus, {
		sleep: async () => {},
		store: opts.store ?? new MemoryMessageStore(),
		...(opts.serviceOptions ?? {})
	})
	service.start()
	return { port, ev, service }
}

test('HB-1038 add.11: the bot-only failed-open cap survives a restart', async () => {
	const store = new MemoryMessageStore()
	const first = makeService({ store, serviceOptions: { botMessageSecret: () => WRONG_SECRET } })
	for (let i = 0; i < 4; i++) {
		const [settled] = first.port.inject(botOnlyNode('BOTCAP'))
		assert.equal(await settled, ACK_DECLINED)
		await sleep(10)
	}
	assert.equal(first.ev.decryptFail.length, 4)
	assert.equal(first.ev.deadLetter.length, 0)
	first.service.dispose()

	// Restart: a fresh service over the same store. One
	// more failed open reaches the cumulative cap of five.
	const second = makeService({ store, serviceOptions: { botMessageSecret: () => WRONG_SECRET } })
	try {
		for (let i = 0; i < 4; i++) {
			const [settled] = second.port.inject(botOnlyNode('BOTCAP'))
			await settled
			await sleep(10)
		}
		assert.equal(second.ev.decryptFail.length, 1, 'only the fifth cumulative failure emits')
		assert.equal(second.ev.deadLetter.length, 1, 'the exhausted payload is dead-lettered after restart')
		assert.equal(second.ev.deadLetter[0].entry.errorCode, 'messages/bot-pending-retry-limit')
	} finally {
		second.service.dispose()
	}
})

test('HB-698 add.48: clearing one sender\'s announce marker never regresses another sender\'s record', async () => {
	// Store wrapper: the first read that returns sender
	// A's marker-carrying record (the clear's read) lets
	// sender B's commit land in the same slot right after
	// — the interleaving a slow host store opens between
	// the clear's read and its write.
	const inner = new MemoryMessageStore()
	let armed = true
	const store = {
		get: (chatId, id) => inner.get(chatId, id),
		getInbound: async (chatId, id) => {
			const record = inner.getInbound(chatId, id)
			if (armed && record !== undefined && record.from === '628222@s.whatsapp.net' && record.announcePending === true) {
				armed = false
				inner.upsert(chatId, {
					id,
					chatId,
					from: '628333@s.whatsapp.net',
					fromMe: false,
					content: { text: 'from B' },
					timestamp: record.timestamp,
					announcePending: true
				})
			}
			return record
		},
		upsert: (chatId, message) => inner.upsert(chatId, message)
	}
	const s = makeService({ store })
	try {
		const [settled] = s.port.inject(encNode('628222@s.whatsapp.net', 'SHARED1'))
		await settled
		await sleep(30)
		const slot = inner.getInbound('628222@s.whatsapp.net', 'SHARED1')
		assert.equal(slot?.from, '628333@s.whatsapp.net', 'sender B\'s committed record survives sender A\'s clear')
		assert.equal(slot?.content?.text, 'from B')
		assert.equal(slot?.announcePending, true, 'sender B\'s marker stands until B\'s own announce clears it')
	} finally {
		s.service.dispose()
	}
})
