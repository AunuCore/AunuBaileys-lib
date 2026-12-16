// Fix 3.0.26 batch B1-messages — server-ack regressions:
// HB-1043 add. 32 (item 11), add. 33 (item 12), add. 34
// (item 13), add. 36 (item 16), add. 37 (item 43). Fully
// offline against fake ports.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'

const SELF = '628111@s.whatsapp.net'
const PEER = '628222@s.whatsapp.net'
const PEER2 = '628333@s.whatsapp.net'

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
const deferred = () => {
	let resolve
	const promise = new Promise((res) => {
		resolve = res
	})
	return { promise, resolve }
}
const pub = (fill) => {
	const out = new Uint8Array(33)
	out[0] = 5
	out.fill(fill, 1)
	return out
}

const makeService = (opts = {}) => {
	const ev = { upserts: [], sendRejected: [], deadLetters: [] }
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
		saveGroupSenderKeyHolders: async () => {}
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
	bus.on('messages.upsert', (event) => ev.upserts.push(event.message))
	bus.on('messages.send-rejected', (event) => ev.sendRejected.push(event))
	bus.on('messages.dead-letter', (event) => ev.deadLetters.push(event.entry))
	const store = opts.store ?? new MemoryMessageStore()
	const service = new MessagesService(port, bus, {
		sleep: async () => {},
		store,
		...(opts.serviceOptions ?? {})
	})
	service.start()
	return { port, ev, service, store }
}

const ackError = (id, attrs = {}) => ({
	tag: 'ack',
	attrs: { class: 'message', id, from: PEER, t: '1700000000', ...attrs },
	content: [{ tag: 'error', attrs: { code: '463', text: 'unreachable' } }]
})
const ackClean = (id, attrs = {}) => ({
	tag: 'ack',
	attrs: { class: 'message', id, from: PEER, t: '1700000000', ...attrs }
})

test('HB-1043 add. 34 (item 13): another account\'s surfaced mark does not retire this ack', async () => {
	const s = makeService()
	try {
		await s.service.send(PEER, { text: 'to A' }, { messageId: 'B1-13' })
		s.port.inject(ackError('B1-13'))
		await waitFor(() => s.ev.sendRejected.length === 1, 'A rejection surfaces')

		await s.service.send(PEER2, { text: 'to B' }, { messageId: 'B1-13' })
		// The server ack names B as sender and A as recipient:
		// A's frame-1 mark must not retire B's verdict.
		s.port.inject(ackError('B1-13', { from: PEER2, recipient: PEER }))
		await waitFor(() => s.ev.sendRejected.length === 2, 'B rejection surfaces')
		assert.equal(s.ev.sendRejected[1].chatId, PEER2)
	} finally {
		s.service.dispose()
	}
})

test('HB-1043 add. 37 (item 43): a failed ack lookup surfaces the orphaned rejection', async () => {
	const inner = new MemoryMessageStore()
	let lookupFails = false
	const store = {
		upsert: (chatId, message) => inner.upsert(chatId, message),
		get: async (chatId, id) => {
			if (lookupFails) {
				throw new Error('store io failure')
			}

			return inner.get(chatId, id)
		},
		getInbound: async (chatId, id) => {
			if (lookupFails) {
				throw new Error('store io failure')
			}

			return inner.getInbound(chatId, id)
		}
	}
	const s = makeService({ store })
	try {
		await s.service.send(PEER, { text: 'committed' }, { messageId: 'B1-43' })
		lookupFails = true
		s.port.inject(ackError('B1-43'))
		await waitFor(() => s.ev.sendRejected.length === 1, 'the orphaned rejection surfaces')
		assert.equal(s.ev.sendRejected[0].chatId, PEER)
		assert.equal(s.ev.deadLetters.length, 1)
	} finally {
		s.service.dispose()
	}
})

test('HB-1043 add. 32 (item 11): a clean ack landing during the lookup retires the rejection', async () => {
	const inner = new MemoryMessageStore()
	const gate = deferred()
	let gateArmed = false
	let gateEntered = false
	const store = {
		upsert: (chatId, message) => inner.upsert(chatId, message),
		get: async (chatId, id) => {
			if (gateArmed) {
				gateArmed = false
				gateEntered = true
				await gate.promise
			}

			return inner.get(chatId, id)
		},
		getInbound: (chatId, id) => inner.getInbound(chatId, id)
	}
	const s = makeService({ store })
	try {
		await s.service.send(PEER, { text: 'accepted late' }, { messageId: 'B1-11' })
		gateArmed = true
		s.port.inject(ackError('B1-11'))
		await waitFor(() => gateEntered, 'the error ack lookup is in flight')
		s.port.inject(ackClean('B1-11'))
		await sleep(30)
		gate.resolve()
		await sleep(80)
		assert.equal(s.ev.sendRejected.length, 0, 'the accepted frame draws no rejection')
		assert.equal(s.ev.deadLetters.length, 0)
	} finally {
		gate.resolve()
		s.service.dispose()
	}
})

test('HB-1043 add. 33 (item 12): a commit landing during the lookup does not resurrect the park', async () => {
	const inner = new MemoryMessageStore()
	const upsertGate = deferred()
	const getGate = deferred()
	let upsertMode = 'gate'
	let getMode = 'ok'
	let getEntered = false
	const store = {
		upsert: async (chatId, message) => {
			if (upsertMode === 'gate') {
				upsertMode = 'ok'
				await upsertGate.promise
			}

			return inner.upsert(chatId, message)
		},
		get: async (chatId, id) => {
			if (getMode === 'gate-throw') {
				getMode = 'ok'
				getEntered = true
				await getGate.promise
				throw new Error('store io failure')
			}

			return inner.get(chatId, id)
		},
		getInbound: (chatId, id) => inner.getInbound(chatId, id)
	}
	const s = makeService({ store })
	try {
		const sending = s.service.send(PEER, { text: 'resurrect?' }, { messageId: 'B1-12' }).then(
			() => 'sent',
			(e) => e.code
		)
		await waitFor(() => s.port.sent.some((node) => node.tag === 'message'), 'frame 1 flushed')
		getMode = 'gate-throw'
		s.port.inject(ackError('B1-12'))
		await waitFor(() => getEntered, 'the ack lookup is in flight')
		upsertGate.resolve()
		assert.equal(await sending, 'sent')
		await waitFor(() => s.ev.sendRejected.length === 1, 'the commit point surfaces the rejection')
		// The lookup now fails: the commit already settled,
		// so the park must not be resurrected from the stale
		// in-flight snapshot.
		getGate.resolve()
		await sleep(80)
		await s.service.send(PEER, { text: 'resurrect?' }, { messageId: 'B1-12' })
		await sleep(80)
		assert.equal(s.ev.sendRejected.length, 1, 'frame 1 is rejected exactly once')
	} finally {
		upsertGate.resolve()
		getGate.resolve()
		s.service.dispose()
	}
})

test('HB-1043 add. 36 (item 16): parked rejections of two frames both surface at the commit point', async () => {
	const inner = new MemoryMessageStore()
	const upsertGate = deferred()
	const getGate = deferred()
	let upsertMode = 'throw'
	let gateNextGet = false
	const store = {
		upsert: async (chatId, message) => {
			if (upsertMode === 'throw') {
				throw new Error('store io failure')
			}

			if (upsertMode === 'gate') {
				await upsertGate.promise
			}

			return inner.upsert(chatId, message)
		},
		get: async (chatId, id) => {
			if (gateNextGet) {
				gateNextGet = false
				await getGate.promise
			}

			return inner.get(chatId, id)
		},
		getInbound: (chatId, id) => inner.getInbound(chatId, id)
	}
	const s = makeService({ store })
	try {
		// Frame 1 flushes; its commit fails, so no commit
		// point ever surfaces a rejection for it.
		await s.service.send(PEER, { text: 'two frames' }, { messageId: 'B1-16' }).then(
			() => 'sent',
			() => 'failed'
		)
		// Ack 1 arrives: no commit in flight, its lookup
		// gates.
		gateNextGet = true
		s.port.inject(ackError('B1-16'))
		await sleep(30)
		// Frame 2 flushes and its commit gates in flight.
		upsertMode = 'gate'
		const second = s.service.send(PEER, { text: 'two frames' }, { messageId: 'B1-16' }).then(
			() => 'sent',
			(e) => e.code
		)
		await waitFor(() => s.port.sent.filter((node) => node.tag === 'message').length === 2, 'frame 2 flushed')
		// Ack 2 parks frame 2's rejection.
		s.port.inject(ackError('B1-16'))
		await sleep(30)
		// Ack 1's lookup lands now: frame 1's rejection
		// parks beside frame 2's — the single-slot park
		// overwrote one of them.
		getGate.resolve()
		await sleep(50)
		upsertGate.resolve()
		assert.equal(await second, 'sent')
		await waitFor(() => s.ev.sendRejected.length >= 2, 'both frames surface')
		assert.equal(s.ev.sendRejected.length, 2)
	} finally {
		upsertGate.resolve()
		getGate.resolve()
		s.service.dispose()
	}
})
