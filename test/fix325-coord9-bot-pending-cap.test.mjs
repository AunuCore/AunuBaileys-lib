// fix325-coord9-bot-pending-cap.test.mjs — batch 3.0.25
// COORD9 item 349 (HB-1038 addendum 8): a bot payload
// whose secret is permanently wrong was retried without
// any attempt cap — every redelivery declined the ack
// and emitted a fresh decrypt-failure forever, and the
// withheld receipt never left. Failed opens are now
// capped (MAX_BOT_MSMSG_FAILED_ATTEMPTS): at the cap the
// pending witnesses clear, a dead letter records the
// loss, and the committed message is receipted so the
// redelivery loop ends. The bot-only twin takes the
// same cap. Fully offline.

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
const signalBotNode = (id) => ({
	tag: 'message',
	attrs: { from: PEER, id },
	content: [
		{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: new Uint8Array([9, 9, 9]) },
		{ tag: 'msmsg', attrs: {}, content: botPayload(id) }
	]
})
const botOnlyNode = (id) => ({
	tag: 'message',
	attrs: { from: PEER, id },
	content: [{ tag: 'msmsg', attrs: {}, content: botPayload(id) }]
})
const deliveryReceipts = (port) => port.sent.filter((node) => node.tag === 'receipt' && node.attrs?.type === undefined)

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
	const ev = { decryptFail: [], metaAi: [], deadLetter: [] }
	bus.on('messages.decrypt-failure', (event) => ev.decryptFail.push(event))
	bus.on('messages.meta-ai', (event) => ev.metaAi.push(event))
	bus.on('messages.dead-letter', (event) => ev.deadLetter.push(event))
	const service = new MessagesService(port, bus, {
		sleep: async () => {},
		store: opts.store ?? new MemoryMessageStore(),
		...(opts.serviceOptions ?? {})
	})
	service.start()
	return { port, ev, service }
}

test('item 349: a permanently wrong bot secret exhausts the pending cap — dead letter, receipt, no more events', async () => {
	const s = makeService({ serviceOptions: { botMessageSecret: () => WRONG_SECRET } })
	try {
		const acks = []
		for (let i = 0; i < 8; i++) {
			const [settled] = s.port.inject(signalBotNode('CAP349'))
			acks.push(await settled)
			await sleep(10)
			if (i === 3) {
				assert.equal(deliveryReceipts(s.port).length, 0, 'the receipt stays withheld inside the cap')
				assert.equal(s.ev.deadLetter.length, 0, 'no dead letter inside the cap')
			}
		}

		// Five failed opens total (the first delivery plus
		// four retries), then the loop ends.
		assert.equal(s.ev.decryptFail.length, 5, 'failed-open events stop at the cap')
		assert.equal(s.ev.metaAi.length, 0)
		assert.equal(s.ev.deadLetter.length, 1, 'the exhausted payload is dead-lettered once')
		assert.equal(s.ev.deadLetter[0].entry.errorCode, 'messages/bot-pending-retry-limit')
		assert.equal(s.ev.deadLetter[0].entry.attempts, 5)
		assert.equal(s.service.deadLetters().length, 1)
		assert.ok(deliveryReceipts(s.port).length >= 1, 'the committed message is finally receipted')
		assert.equal(acks[0], ACK_DECLINED, 'inside the cap the ack still declines')
		assert.notEqual(acks[7], ACK_DECLINED, 'past the cap the stanza is acked, not declined forever')
	} finally {
		s.service.dispose()
	}
})

test('item 349 control: a secret landing inside the cap still recovers the payload', async () => {
	let secretOk = false
	const s = makeService({ serviceOptions: { botMessageSecret: () => (secretOk ? BOT_SECRET : WRONG_SECRET) } })
	try {
		const [first] = s.port.inject(signalBotNode('CAP349B'))
		assert.equal(await first, ACK_DECLINED)
		const [second] = s.port.inject(signalBotNode('CAP349B'))
		assert.equal(await second, ACK_DECLINED)
		secretOk = true
		const [third] = s.port.inject(signalBotNode('CAP349B'))
		await third
		await sleep(10)
		assert.equal(s.ev.metaAi.length, 1, 'the payload lands once the secret is right')
		assert.equal(s.ev.deadLetter.length, 0)
		assert.ok(deliveryReceipts(s.port).length >= 1)
	} finally {
		s.service.dispose()
	}
})

test('item 349: the bot-only twin takes the same cap instead of declining forever', async () => {
	const s = makeService({ serviceOptions: { botMessageSecret: () => WRONG_SECRET } })
	try {
		const acks = []
		for (let i = 0; i < 7; i++) {
			const [settled] = s.port.inject(botOnlyNode('CAP349C'))
			acks.push(await settled)
			await sleep(10)
		}

		assert.equal(acks[0], ACK_DECLINED, 'inside the cap the ack declines for redelivery')
		assert.notEqual(acks[6], ACK_DECLINED, 'past the cap the stanza is acked away')
		assert.equal(s.ev.decryptFail.length, 5, 'failed-open events stop at the cap')
		assert.equal(s.ev.deadLetter.length, 1, 'the exhausted bot-only payload is dead-lettered once')
		assert.equal(s.ev.metaAi.length, 0)
	} finally {
		s.service.dispose()
	}
})

test('item 349: the attempt count survives a restart through the durable pending record', async () => {
	const store = new MemoryMessageStore()
	const first = makeService({ store, serviceOptions: { botMessageSecret: () => WRONG_SECRET } })
	for (let i = 0; i < 3; i++) {
		const [settled] = first.port.inject(signalBotNode('CAP349D'))
		await settled
		await sleep(10)
	}

	assert.equal(first.ev.decryptFail.length, 3)
	assert.equal(first.ev.deadLetter.length, 0)
	first.service.dispose()

	const second = makeService({ store, serviceOptions: { botMessageSecret: () => WRONG_SECRET } })
	try {
		for (let i = 0; i < 4; i++) {
			const [settled] = second.port.inject(signalBotNode('CAP349D'))
			await settled
			await sleep(10)
		}

		// The durable count (3) floors the new process:
		// only two more failed opens fit under the cap.
		assert.equal(second.ev.decryptFail.length, 2, 'the restarted process inherits the spent attempts')
		assert.equal(second.ev.deadLetter.length, 1)
		assert.ok(deliveryReceipts(second.port).length >= 1)
	} finally {
		second.service.dispose()
	}
})
