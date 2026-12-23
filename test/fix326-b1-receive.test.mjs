// Fix 3.0.26 batch B1-messages — receive-path regressions:
// HB-1064 add. 1 (item 36), HB-742 add. 5 (item 37),
// HB-723 add. 11 (item 39), HB-1038 add. 9 (item 146),
// HB-540 add. 4 (item 147), HB-609 add. 108 (item 149),
// HB-737 add. 9 (item 161). Fully offline against fake ports.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { ACK_DECLINED } from '../dist/esm/client/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { KernelError, SignalError } from '../dist/esm/kernel/errors.js'
import { encryptMsmsgBotMessage } from '../dist/esm/services/meta-ai.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'

const SELF = '628111@s.whatsapp.net'
const PEER = '628222@s.whatsapp.net'
const PEER2 = '628333@s.whatsapp.net'
const GROUP = '120363001@g.us'
const BOT_SECRET = new Uint8Array(32).fill(4)

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const waitFor = async (pred, label) => {
	for (let i = 0; i < 600; i++) {
		if (pred()) {
			return
		}

		await sleep(5)
	}

	throw new Error(`timed out waiting for ${label}`)
}
const pub = (fill) => {
	const out = new Uint8Array(33)
	out[0] = 5
	out.fill(fill, 1)
	return out
}

const makeService = (opts = {}) => {
	const ev = { upserts: [], decryptFail: [], deadLetters: [], overflow: [], escalations: [], viewOnce: [], retryReceipts: [] }
	const signal = {
		encryptForPeer: async (_peerId, protoBytes) => ({ kind: 'msg', body: new Uint8Array(protoBytes) }),
		encryptForGroup: async (_groupId, protoBytes) => new Uint8Array(protoBytes),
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
		peerSessionInfo: async () => undefined,
		loadGroupSenderKeyHolders: async () => undefined,
		saveGroupSenderKeyHolders: async () => {},
		...(opts.signal ?? {})
	}
	const port = {
		signal,
		identity: new IdentityMap(),
		sent: [],
		handlers: new Map(),
		sendNode(node) {
			this.sent.push(node)
		},
		sendNodeTracked: async (node) => {
			port.sent.push(node)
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
	bus.on('messages.upsert', (event) => ev.upserts.push(event.message))
	bus.on('messages.decrypt-failure', (event) => ev.decryptFail.push(event))
	bus.on('messages.dead-letter', (event) => ev.deadLetters.push(event.entry))
	bus.on('messages.receive-queue-overflow', (event) => ev.overflow.push(event))
	bus.on('messages.decrypt-failure-escalation', (event) => ev.escalations.push(event))
	bus.on('messages.view-once-unavailable', (event) => ev.viewOnce.push(event))
	const store = opts.store ?? new MemoryMessageStore()
	const service = new MessagesService(port, bus, {
		sleep: async () => {},
		store,
		...(opts.serviceOptions ?? {})
	})
	service.start()
	return { port, ev, service, store }
}

const encNode = (id, attrs = {}, encAttrs = {}) => ({
	tag: 'message',
	attrs: { from: PEER, id, ...attrs },
	content: [{ tag: 'enc', attrs: { v: '2', type: 'msg', ...encAttrs }, content: new Uint8Array([9, 9, 9]) }]
})
const retryReceipts = (port) => port.sent.filter((node) => node.tag === 'receipt' && node.attrs?.type === 'retry')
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

test('HB-1064 add. 1 (item 36): a hidden stanza that fails to parse carries the hidden mark', async () => {
	const s = makeService({
		signal: {
			decryptFromPeer: async () => new Uint8Array([0x0a, 0x05, 0x01])
		}
	})
	try {
		const [delivery] = s.port.inject(encNode('B1-36', {}, { 'decrypt-fail': 'hide' }))
		await delivery
		const failure = s.ev.decryptFail.find((event) => event.id === 'B1-36')
		assert.ok(failure !== undefined, 'the parse failure surfaces')
		assert.equal(failure.hidden, true, 'the hidden mark rides the parse failure')
	} finally {
		s.service.dispose()
	}
})

test('HB-1064 add. 1 (item 36): a hidden reaction stanza without an enc node carries the hidden mark', async () => {
	const s = makeService()
	try {
		const [delivery] = s.port.inject({ tag: 'message', attrs: { from: PEER, id: 'B1-36B', type: 'reaction' }, content: [] })
		await delivery
		const failure = s.ev.decryptFail.find((event) => event.id === 'B1-36B')
		assert.ok(failure !== undefined)
		assert.equal(failure.code, 'messages/no-enc-node')
		assert.equal(failure.hidden, true)
	} finally {
		s.service.dispose()
	}
})

test('HB-742 add. 5 (item 37): fat bodies parked at unsampled tail indexes overflow the receive queue', async () => {
	let releaseDecrypt
	const decryptGate = new Promise((resolve) => {
		releaseDecrypt = resolve
	})
	let decryptCalls = 0
	const s = makeService({
		signal: {
			decryptFromPeer: async () => {
				decryptCalls += 1
				if (decryptCalls === 1) {
					await decryptGate
				}

				return buildMessageProto({ text: 'hi' })
			}
		}
	})
	try {
		// Occupy the chat's receive queue first: the byte
		// cap judges a stanza against the queue it joins.
		const [occupier] = s.port.inject(encNode('B1-37-occupier'))
		await waitFor(() => decryptCalls === 1, 'the occupier is in flight')
		const children = [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: new Uint8Array([9]) }]
		// 8192 examined children, then a 5000-child tail.
		// The old sampler stepped remaining/64 = 78: fat
		// bodies at offset % 78 === 1 were never sampled.
		for (let i = 0; i < 8191; i++) {
			children.push({ tag: 'x', attrs: {}, content: new Uint8Array([1]) })
		}

		for (let offset = 0; offset < 5000; offset++) {
			const fat = offset % 78 === 1
			children.push({ tag: 'x', attrs: {}, content: fat ? new Uint8Array(200_000) : new Uint8Array([1]) })
		}

		const [delivery] = s.port.inject({ tag: 'message', attrs: { from: PEER, id: 'B1-37' }, content: children })
		assert.equal(await delivery, ACK_DECLINED, 'the over-budget stanza is refused at admission')
		assert.equal(s.ev.overflow.length, 1)
		releaseDecrypt()
		await occupier
		assert.equal(s.ev.upserts.length, 1, 'only the occupier committed')
	} finally {
		releaseDecrypt()
		s.service.dispose()
	}
})

test('HB-723 add. 11 (item 39): a view-once notice naming a third-party participant is refused', async () => {
	const s = makeService()
	try {
		s.port.inject({
			tag: 'notification',
			attrs: { type: 'view_once_unavailable_fanout', from: PEER, id: 'B1-39', participant: PEER2 }
		})
		await sleep(50)
		assert.equal(s.ev.viewOnce.length, 0, 'no false attribution event')
		assert.equal(retryReceipts(s.port).length, 0, 'no retry receipt rides to the peer')

		s.port.inject({
			tag: 'notification',
			attrs: { type: 'view_once_unavailable_fanout', from: PEER, id: 'B1-39B', participant: PEER }
		})
		await waitFor(() => s.ev.viewOnce.length === 1, 'the bound participant notice surfaces')
	} finally {
		s.service.dispose()
	}
})

test('HB-1038 add. 9 (item 146): a transiently unavailable bot secret never spends the failed-open cap', async () => {
	const s = makeService({
		serviceOptions: {
			botMessageSecret: () => {
				throw new Error('secret store unreachable')
			}
		}
	})
	try {
		for (let round = 0; round < 7; round++) {
			const [delivery] = s.port.inject(botOnlyNode('B1-146'))
			assert.equal(await delivery, ACK_DECLINED, `round ${round + 1} declines for redelivery`)
		}

		assert.equal(s.ev.deadLetters.length, 0, 'no dead letter for a resolver outage')
		assert.ok(s.ev.decryptFail.some((event) => event.code === 'meta-ai/secret-unavailable'))
	} finally {
		s.service.dispose()
	}
})

test('HB-540 add. 4 (item 147): a group load-phase failure declines below the threshold and acks at it', async () => {
	const s = makeService({
		signal: {
			decryptFromGroup: async () => {
				throw new SignalError('no-sender-key', 'no sender-key state')
			}
		}
	})
	const groupNode = (id) => ({
		tag: 'message',
		attrs: { from: GROUP, participant: PEER, id },
		content: [{ tag: 'enc', attrs: { v: '2', type: 'skmsg' }, content: new Uint8Array([9, 9, 9]) }]
	})
	try {
		// HB-540 add. 5 / HB-609 add. 121 (3.0.28): the
		// decline budget is per message — the same stanza
		// redelivered declines twice, then acks away at
		// its own budget while the per-peer run escalates.
		const [first] = s.port.inject(groupNode('B1-147'))
		assert.equal(await first, ACK_DECLINED, 'the first load-phase failure declines for the distribution')
		const [second] = s.port.inject(groupNode('B1-147'))
		assert.equal(await second, ACK_DECLINED)
		const [third] = s.port.inject(groupNode('B1-147'))
		assert.equal(await third, undefined, 'at the decline budget the stanza acks away')
		// Batch 3.1.3 amendment (fix1961): redeliveries of one id
		// no longer advance the channel load run, so two distinct
		// failing ids complete the run to its escalation.
		for (const id of ['B1-147b', 'B1-147c']) {
			const [delivery] = s.port.inject(groupNode(id))
			assert.equal(await delivery, ACK_DECLINED)
		}
		assert.equal(s.ev.escalations.length, 1)
	} finally {
		s.service.dispose()
	}
})

test('HB-609 add. 108 (item 149): the structured mac-failed code counts on the MAC run, not the generic strike run', async () => {
	let mode = 'mac'
	const s = makeService({
		signal: {
			decryptFromPeer: async () => {
				if (mode === 'mac') {
					throw new SignalError('mac-failed', 'provider verdict without legacy wording')
				}

				throw new SignalError('decrypt-flake', 'provider verdict in new wording')
			}
		}
	})
	try {
		// Two MAC failures: the MAC run stands at 2,
		// below its escalation threshold.
		for (let round = 0; round < 2; round++) {
			const [delivery] = s.port.inject(encNode(`B1-149-${round}`))
			await delivery
		}

		// One generic failure: on the MAC
		// accounting it is strike 1 and nothing
		// escalates; folded into the generic run (the
		// pre-fix classification) it would be strike 3
		// and draw the recovery receipt at once.
		mode = 'corrupt'
		const [third] = s.port.inject(encNode('B1-149-2'))
		await third
		await sleep(80)
		// fix1758 amendment: the two MAC failures drew their
		// below-threshold bundled receipts; the mixed run still
		// does not escalate or reset (that core is unchanged).
		assert.equal(retryReceipts(s.port).length, 2, 'below-threshold MAC receipts only; the mixed run does not escalate (fix1758)')
		// The third MAC failure completes the MAC run
		// and draws the recovery receipt.
		mode = 'mac'
		const [fourth] = s.port.inject(encNode('B1-149-3'))
		await fourth
		await waitFor(() => retryReceipts(s.port).length >= 3, 'the MAC run draws the recovery receipt')
	} finally {
		s.service.dispose()
	}
})

test('HB-609 add. 108 (item 149): a structured macFailure marker classifies without legacy wording', async () => {
	const s = makeService({
		signal: {
			decryptFromPeer: async () => {
				throw new KernelError('signal/invalid-ciphertext', 'provider verdict in new wording', { macFailure: true })
			}
		}
	})
	try {
		for (let round = 0; round < 3; round++) {
			const [delivery] = s.port.inject(encNode(`B1-149B-${round}`))
			await delivery
		}

		await waitFor(() => retryReceipts(s.port).length >= 1, 'the marked MAC run draws the recovery receipt')
	} finally {
		s.service.dispose()
	}
})

test('HB-737 add. 9 (item 161): a record committed under the hosted form refuses the plain duplicate', async () => {
	const s = makeService()
	try {
		const [delivery] = s.port.inject({
			tag: 'message',
			attrs: { from: '628222@hosted', id: 'B1-161' },
			content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: new Uint8Array([9, 9, 9]) }]
		})
		await delivery
		assert.equal(s.ev.upserts.length, 1)
		assert.equal(s.ev.upserts[0].chatId, '628222@hosted')
		const err = await s.service.send(PEER, { text: 'different' }, { messageId: 'B1-161' }).then(
			() => undefined,
			(e) => e
		)
		assert.ok(err !== undefined, 'the plain spelling meets the hosted record')
		assert.equal(err.code, 'messages/inbound-id-collision')
	} finally {
		s.service.dispose()
	}
})
