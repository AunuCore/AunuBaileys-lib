// Fix 3.0.25 COORD3 regression tests — run-2898 susulan
// items 279-284, 286, 287 (HB-1043 add. 19-23, HB-614
// add. 21, HB-885 add. 7, HB-981 add. 3). Fully offline
// against fake ports.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'

const SELF = '628111@s.whatsapp.net'
const PEER = '628222@s.whatsapp.net'
const PEER_DEV = '628222:3@s.whatsapp.net'
const MEMBER = '628333@s.whatsapp.net'
const GROUP = '120363001@g.us'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const waitFor = async (pred, label, budgetMs = 8000) => {
	const deadline = Date.now() + budgetMs
	while (Date.now() < deadline) {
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
const goodBundle = () => ({
	signedPreKey: { keyId: 1, keyPair: { publicKey: pub(7) }, signature: new Uint8Array(64).fill(9) },
	preKeys: [{ keyId: 2, keyPair: { publicKey: pub(10) } }]
})

const makeService = (opts = {}) => {
	const ev = {
		sendRejected: [],
		distributionFailed: [],
		retryNotFound: [],
		receiptFail: [],
		commitFailedAfterSend: [],
		lockAbandoned: []
	}
	const signal = {
		encryptForPeer: async (_peerId, protoBytes) => ({ kind: 'msg', body: new Uint8Array(protoBytes) }),
		encryptForGroup: async (_groupId, protoBytes) => new Uint8Array(protoBytes),
		createGroupSession: async () => ({ keyId: 1, distributionMessage: new Uint8Array([1]) }),
		rotateGroupSession: async () => ({ keyId: 2, distributionMessage: new Uint8Array([2]) }),
		processPeerBundle: async () => {},
		decryptFromPeer: async () => buildMessageProto({ text: 'hi' }),
		decryptFromGroup: async () => buildMessageProto({ text: 'hi' }),
		processGroupDistribution: async () => {},
		resetPeer: async () => {},
		ownPreKeyBundle: async () => goodBundle(),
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
		historyCommits: 0,
		noteHistorySyncCommitted() {
			this.historyCommits += 1
		},
		sendNode(node) {
			this.sent.push(node)
		},
		sendNodeTracked: opts.sendNodeTracked ?? (async (node) => {
			port.sent.push(node)
		}),
		onNode(tag, handler) {
			if (!this.handlers.has(tag)) {
				this.handlers.set(tag, new Set())
			}

			this.handlers.get(tag).add(handler)
			return () => { this.handlers.get(tag).delete(handler) } // fix2024: void ack (delete boolean is a refused primitive ack)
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
	if (opts.port !== undefined) {
		Object.assign(port, opts.port)
	}

	const bus = new TypedBus()
	bus.on('messages.send-rejected', (event) => ev.sendRejected.push(event))
	bus.on('messages.distribution-failed', (event) => ev.distributionFailed.push(event))
	bus.on('messages.retry-not-found', (event) => ev.retryNotFound.push(event))
	bus.on('messages.receipt-failed', (event) => ev.receiptFail.push(event))
	bus.on('messages.commit-failed-after-send', (event) => ev.commitFailedAfterSend.push(event))
	bus.on('messages.lock-abandoned', (event) => ev.lockAbandoned.push(event))
	const store = opts.store ?? new MemoryMessageStore()
	const service = new MessagesService(port, bus, {
		sleep: async () => {},
		store,
		...(opts.serviceOptions ?? {})
	})
	service.start()
	return { port, ev, service, signal, bus, store }
}

const messageFramesTo = (port, to) => port.sent.filter((node) => node.tag === 'message' && node.attrs?.to === to)
const ackError = (id, from = PEER, code = '463') => ({
	tag: 'ack',
	attrs: { class: 'message', id, from, t: '1700000000' },
	content: [{ tag: 'error', attrs: { code, text: 'unreachable' } }]
})
const retryReceipt = (id, from = PEER) => ({
	tag: 'receipt',
	attrs: { type: 'retry', from, id },
	content: [{ tag: 'retry', attrs: { count: '1' } }]
})

test('HB-1043 add. 19 (item 279): commit-failed fallback covers every computed form across dispose+restart', async () => {
	const inner = new MemoryMessageStore()
	let serviceRef
	let armed = true
	const store = {
		upsert: async (chatId, message) => {
			if (armed) {
				armed = false
				serviceRef?.dispose()
				throw new Error('store io hiccup')
			}

			return inner.upsert(chatId, message)
		},
		get: (chatId, id) => inner.get(chatId, id),
		getInbound: (chatId, id) => inner.getInbound(chatId, id)
	}
	const s = makeService({ store })
	serviceRef = s.service
	try {
		// Device-form send: frame leaves, primary commit fails
		// with disposal landing inside the commit await, so
		// the bare-form mirror is skipped.
		await s.service.send(PEER_DEV, { text: 'satu' }, { messageId: 'F279' })
		assert.equal(messageFramesTo(s.port, PEER_DEV).length + messageFramesTo(s.port, PEER).length, 1)
		s.service.start()
		// The bare-form re-send under the same id with
		// different content must meet the fallback.
		await assert.rejects(
			s.service.send(PEER, { text: 'beda' }, { messageId: 'F279' }),
			(error) => error.code === 'messages/duplicate-message-id',
			'the bare-form duplicate is refused after the restart'
		)
		assert.equal(messageFramesTo(s.port, PEER_DEV).length + messageFramesTo(s.port, PEER).length, 1, 'no second frame left')
		// Identical content stays the legitimate re-send.
		await s.service.send(PEER, { text: 'satu' }, { messageId: 'F279' })
		assert.equal(messageFramesTo(s.port, PEER_DEV).length + messageFramesTo(s.port, PEER).length, 2)
	} finally {
		s.service.dispose()
	}
})

test('HB-614 add. 21 (item 280): a hold-lock-timeout re-send keeps its retry-cap charge', async () => {
	let slowFlush = false
	const s = makeService({
		serviceOptions: { lockTimeoutMs: 120 },
		sendNodeTracked: async (node) => {
			if (slowFlush) {
				await sleep(300)
			}

			s.port.sent.push(node)
		}
	})
	try {
		await s.service.send(PEER, { text: 'asli' }, { messageId: 'R280' })
		assert.equal(messageFramesTo(s.port, PEER).length, 1)
		slowFlush = true
		for (let round = 0; round < 7; round++) {
			const [handled] = s.port.inject(retryReceipt('R280'))
			await handled
			// Let the in-flight re-send settle and commit
			// before the next receipt is judged.
			await sleep(450)
		}

		assert.equal(messageFramesTo(s.port, PEER).length, 6, 'the cap stops at five re-sends despite every caller timing out on the hold')
		assert.ok(
			s.ev.retryNotFound.some((event) => event.reason === 'retry-limit'),
			'the cap verdict surfaces'
		)
	} finally {
		s.service.dispose()
	}
})

test('HB-1043 add. 20 (item 281): a rejection after a failed commit surfaces instead of orphaning in the park', async () => {
	const inner = new MemoryMessageStore()
	const store = {
		upsert: async () => {
			throw new Error('store down')
		},
		get: (chatId, id) => inner.get(chatId, id),
		getInbound: (chatId, id) => inner.getInbound(chatId, id)
	}
	const s = makeService({ store })
	try {
		await s.service.send(PEER, { text: 'hilang' }, { messageId: 'A281' })
		assert.equal(s.ev.commitFailedAfterSend.length, 1)
		const [handled] = s.port.inject(ackError('A281'))
		await handled
		assert.equal(s.ev.sendRejected.length, 1, 'the server rejection surfaces at once')
		assert.equal(s.ev.sendRejected[0].stanzaCode, '463')
		assert.equal(s.service.deadLetters().length, 1)
		assert.equal(s.service.deadLetters()[0].errorCode, 'messages/server-rejected')
		const [again] = s.port.inject(ackError('A281'))
		await again
		assert.equal(s.ev.sendRejected.length, 1, 'a repeated ack records nothing twice')
		assert.equal(s.service.deadLetters().length, 1)
	} finally {
		s.service.dispose()
	}
})

test('HB-1043 add. 21 (item 282A): a hung tracked handoff exhausts into the dead-letter list', async () => {
	const s = makeService({
		serviceOptions: { lockTimeoutMs: 60 },
		sendNodeTracked: () => new Promise(() => {})
	})
	try {
		await assert.rejects(
			s.service.send(PEER, { text: 'gantung' }, { messageId: 'H282' }),
			(error) => error.code === 'messages/lock-timeout',
			'the caller is rescued by the lock race'
		)
		await waitFor(() => s.service.deadLetters().length === 1, 'the hung send dead-letters')
		assert.equal(s.service.deadLetters()[0].errorCode, 'transport/send-failed')
	} finally {
		s.service.dispose()
	}
})

test('HB-1043 add. 21 (item 282B): a wedged send token does not park a frame-0 ack after restart', async () => {
	let hanging = true
	const s = makeService({
		serviceOptions: { lockTimeoutMs: 60 },
		sendNodeTracked: async (node) => {
			if (hanging) {
				await new Promise(() => {})
			}

			s.port.sent.push(node)
		}
	})
	try {
		await assert.rejects(s.service.send(PEER, { text: 'gantung' }, { messageId: 'H282B' }), (error) => error.code === 'messages/lock-timeout')
		// Dispose well inside the abandon horizon, while the
		// attempt is still wedged, then restart healthy.
		await sleep(150)
		s.service.dispose()
		hanging = false
		s.service.start()
		const [handled] = s.port.inject(ackError('H282B'))
		await handled
		await s.service.send(PEER, { text: 'sehat' }, { messageId: 'H282B' })
		assert.equal(messageFramesTo(s.port, PEER).length, 1, 'the healthy frame left')
		assert.equal(s.ev.sendRejected.length, 0, 'no false rejection surfaces')
		assert.equal(s.service.deadLetters().length, 0)
	} finally {
		s.service.dispose()
	}
})

test('HB-1043 add. 22 (item 283): an ack repeated after flush-count eviction does not dead-letter twice', async () => {
	// An unbounded store: the committed record must survive
	// the filler flood (the memory store's own per-chat cap
	// would evict it and mask the ack-table asymmetry).
	const records = new Map()
	const store = {
		upsert: async (chatId, message) => {
			records.set(`${chatId}\n${message.id}`, message)
		},
		get: async (chatId, id) => records.get(`${chatId}\n${id}`),
		getInbound: async () => undefined
	}
	const s = makeService({ store })
	try {
		await s.service.send(PEER, { text: 'satu' }, { messageId: 'E283' })
		const [first] = s.port.inject(ackError('E283'))
		await first
		assert.equal(s.ev.sendRejected.length, 1)
		assert.equal(s.service.deadLetters().length, 1)
		const [repeat] = s.port.inject(ackError('E283'))
		await repeat
		assert.equal(s.service.deadLetters().length, 1, 'control: the repeat before eviction records nothing')
		// 2050 filler sends churn the flush-count table past
		// both tiers while the surfaced mark survives.
		for (let i = 0; i < 2050; i++) {
			await s.service.send(PEER, { text: 'isi' }, { messageId: `FILL${i}` })
		}

		const [afterEviction] = s.port.inject(ackError('E283'))
		await afterEviction
		assert.equal(s.ev.sendRejected.length, 1, 'the evicted-count repeat is retired')
		assert.equal(s.service.deadLetters().length, 1)
	} finally {
		s.service.dispose()
	}
})

test('HB-885 add. 7 (item 284): the retry-receipt hop bound is clamped to the timer ceiling', async () => {
	const inner = new MemoryMessageStore()
	let slowGet = false
	const store = {
		upsert: (chatId, message) => inner.upsert(chatId, message),
		get: async (chatId, id) => {
			if (slowGet) {
				await sleep(25)
			}

			return inner.get(chatId, id)
		},
		getInbound: (chatId, id) => inner.getInbound(chatId, id)
	}
	const s = makeService({ store, serviceOptions: { lockTimeoutMs: 1_000_000_000 } })
	try {
		await s.service.send(PEER, { text: 'hop' }, { messageId: 'T284' })
		assert.equal(messageFramesTo(s.port, PEER).length, 1)
		slowGet = true
		const [handled] = s.port.inject(retryReceipt('T284'))
		await handled
		await waitFor(() => messageFramesTo(s.port, PEER).length === 2, 'the re-send leaves')
		assert.equal(
			s.ev.receiptFail.filter((event) => event.code === 'messages/retry-receipt-timeout').length,
			0,
			'no hop timeout fires'
		)
	} finally {
		s.service.dispose()
	}
})

test('HB-981 add. 3 (item 286): a hung distribution settles, releases the group lock, and stays released after restart', async () => {
	let hanging = true
	const s = makeService({
		serviceOptions: { lockTimeoutMs: 20 },
		signal: {
			encryptForPeer: async (_peerId, protoBytes) => {
				if (hanging) {
					await new Promise(() => {})
				}

				return { kind: 'msg', body: new Uint8Array(protoBytes) }
			}
		}
	})
	try {
		await assert.rejects(
			s.service.send(GROUP, { text: 'grup' }, { messageId: 'G286', groupMembers: [MEMBER] }),
			(error) => error.code === 'messages/lock-timeout',
			'the caller is rescued by the lock race'
		)
		await waitFor(() => s.service.deadLetters().length >= 1, 'the wedged group send settles into a dead letter', 30000)
		hanging = false
		await s.service.send(GROUP, { text: 'grup lagi' }, { messageId: 'G286B', groupMembers: [MEMBER] })
		assert.ok(messageFramesTo(s.port, GROUP).length >= 1, 'the next group send leaves')
		s.service.dispose()
		s.service.start()
		await s.service.send(GROUP, { text: 'sesudah restart' }, { messageId: 'G286C', groupMembers: [MEMBER] })
		assert.ok(messageFramesTo(s.port, GROUP).length >= 2, 'the restarted service sends to the group')
	} finally {
		s.service.dispose()
	}
})

test('HB-1043 add. 23 (item 287): distribution tracking holds the worst-case in-flight group', async () => {
	const members = []
	for (let i = 0; i < 1024; i++) {
		members.push(`628${100000 + i}:1@s.whatsapp.net`)
	}

	const s = makeService()
	try {
		await s.service.send(GROUP, { text: 'besar' }, { messageId: 'G287', groupMembers: members })
		const firstFrames = messageFramesTo(s.port, members[0])
		assert.equal(firstFrames.length, 1)
		const distributionId = firstFrames[0].attrs.id
		const [handled] = s.port.inject(ackError(distributionId, members[0]))
		await handled
		assert.equal(s.ev.distributionFailed.length, 1, 'the first member error ack finds its tracking')
		assert.equal(s.ev.distributionFailed[0].member, members[0])
		await s.service.send(GROUP, { text: 'lagi' }, { messageId: 'G287B', groupMembers: members })
		assert.equal(messageFramesTo(s.port, members[0]).length, 2, 'the rejected member is re-supplied')
		assert.equal(messageFramesTo(s.port, members[1]).length, 1, 'healthy members are not re-supplied')
	} finally {
		s.service.dispose()
	}
})
