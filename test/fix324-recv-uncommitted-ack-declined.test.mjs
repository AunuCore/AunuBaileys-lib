// Fix 3.0.24 regression tests — HB-1035 addendum 25: a
// transient uncommitted receive outcome completed the
// handler normally, so the core ack went out and the
// server never redelivered — the never-committed records,
// recovery receipts and bot-pending retries built on that
// redelivery were unreachable exactly on the failures
// they exist for. Every transient uncommitted outcome now
// declines the ack; terminal outcomes (parse failure)
// still ack. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { ACK_DECLINED } from '../dist/esm/client/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { SignalError } from '../dist/esm/kernel/errors.js'
import { ProtoWriter } from '../dist/esm/kernel/session/index.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'

const SELF = '628111@s.whatsapp.net'
const PEER = '628222@s.whatsapp.net'
const GROUP = '120363001@g.us'
const CHANNEL = '120363555@newsletter'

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

const historyProtoBytes = () => {
	const notification = new ProtoWriter().varintField(6, 3).varintField(7, 80).finish()
	const protocol = new ProtoWriter().varintField(2, 5).bytesField(6, notification).finish()
	return new ProtoWriter().bytesField(12, protocol).finish()
}

const keyShareProtoBytes = () => {
	const keyIdMessage = new ProtoWriter().bytesField(1, Buffer.from('appstate-key-1', 'utf8')).finish()
	const keyDataMessage = new ProtoWriter().bytesField(1, Buffer.alloc(32, 0x2a)).varintField(3, 1765000000).finish()
	const key = new ProtoWriter().bytesField(1, keyIdMessage).bytesField(2, keyDataMessage).finish()
	const share = new ProtoWriter().bytesField(1, key).finish()
	const protocol = new ProtoWriter().varintField(2, 7).bytesField(7, share).finish()
	return new ProtoWriter().bytesField(12, protocol).finish()
}

const makeService = (opts = {}) => {
	const state = { plaintext: buildMessageProto({ text: 'hi' }), decryptCalls: 0 }
	const signal = {
		encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([1]) }),
		encryptForGroup: async () => new Uint8Array([1]),
		createGroupSession: async () => ({ keyId: 1, distributionMessage: new Uint8Array([1]) }),
		processPeerBundle: async () => {},
		decryptFromPeer: async () => state.plaintext,
		decryptFromGroup: async () => state.plaintext,
		processGroupDistribution: async () => {},
		resetPeer: async () => {},
		ownPreKeyBundle: async () => goodBundle(),
		identityKeyPair: async () => ({ publicKey: pub(12) }),
		registrationId: async () => 4242,
		peerSessionInfo: async () => undefined,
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
		},
		...(opts.port ?? {})
	}
	const bus = new TypedBus()
	const ev = { commitFail: [], decryptFail: [], upserts: [] }
	bus.on('messages.commit-failed', (event) => ev.commitFail.push(event))
	bus.on('messages.decrypt-failure', (event) => ev.decryptFail.push(event))
	bus.on('messages.upsert', (event) => ev.upserts.push(event))
	const service = new MessagesService(port, bus, {
		sleep: async () => {},
		store: opts.store ?? new MemoryMessageStore(),
		...(opts.serviceOptions ?? {})
	})
	service.start()
	return { port, ev, service, state }
}

const encNode = (attrs, extra = []) => ({
	tag: 'message',
	attrs,
	content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: new Uint8Array([9, 9, 9]) }, ...extra]
})
const deliveryReceipts = (port) => port.sent.filter((node) => node.tag === 'receipt' && node.attrs?.type === undefined)
const retryReceipts = (port) => port.sent.filter((node) => node.tag === 'receipt' && node.attrs?.type === 'retry')

test('HB-1035 add. 25: a transient commit failure declines the ack and the redelivery recovers', async () => {
	const inner = new MemoryMessageStore()
	let failuresLeft = 1
	const store = {
		upsert: async (chatId, message) => {
			if (failuresLeft > 0) {
				failuresLeft -= 1
				throw new Error('store io hiccup')
			}

			inner.upsert(chatId, message)
		},
		get: (chatId, id) => inner.get(chatId, id),
		getInbound: (chatId, id) => inner.getInbound(chatId, id)
	}
	let decryptCalls = 0
	const s = makeService({
		store,
		signal: {
			decryptFromPeer: async () => {
				decryptCalls += 1
				if (decryptCalls === 2) {
					throw new SignalError('replayed-message', 'key consumed by the uncommitted first delivery')
				}

				return buildMessageProto({ text: 'hi' })
			}
		}
	})
	try {
		const [first] = s.port.inject(encNode({ from: PEER, id: 'C1' }))
		assert.equal(await first, ACK_DECLINED, 'the uncommitted stanza declines the core ack')
		assert.equal(s.ev.commitFail.length, 1)
		assert.equal(deliveryReceipts(s.port).length, 0, 'no delivery receipt for an uncommitted message')
		assert.equal(s.ev.upserts.length, 0)

		// The redelivery the declined ack provokes meets the
		// never-committed record and draws the recovery receipt.
		const [second] = s.port.inject(encNode({ from: PEER, id: 'C1' }))
		await second
		assert.equal(retryReceipts(s.port).length, 1, 'the redelivery draws the bundled recovery receipt')

		// The peer re-encrypts fresh; the store is healthy now.
		const [third] = s.port.inject(encNode({ from: PEER, id: 'C1' }))
		assert.equal(await third, undefined, 'the recovered stanza acks after its commit')
		assert.equal(deliveryReceipts(s.port).length, 1)
		assert.equal(s.ev.upserts.length, 1)
	} finally {
		s.service.dispose()
	}
})

test('HB-1035 add. 25: a failed sender-key distribution declines the ack', async () => {
	let distCalls = 0
	const s = makeService({
		signal: {
			decryptFromPeer: async () =>
				buildMessageProto({ senderKeyDistribution: { groupId: GROUP, distribution: new Uint8Array([4, 5, 6]) } }),
			processGroupDistribution: async () => {
				distCalls += 1
				if (distCalls === 1) {
					throw new SignalError('store-failed', 'transient provider failure')
				}
			}
		}
	})
	try {
		const [first] = s.port.inject(encNode({ from: PEER, id: 'D1' }))
		assert.equal(await first, ACK_DECLINED)
		assert.equal(s.ev.decryptFail.length, 1)
		assert.equal(deliveryReceipts(s.port).length, 0)
	} finally {
		s.service.dispose()
	}
})

test('HB-1035 add. 25: a throwing history processor declines the ack', async () => {
	const s = makeService({
		signal: { decryptFromPeer: async () => historyProtoBytes() },
		serviceOptions: {
			historySyncProcessor: {
				handleNotification: async () => {
					throw new Error('download exploded')
				}
			}
		}
	})
	try {
		const [settled] = s.port.inject(encNode({ from: PEER, id: 'H1' }))
		assert.equal(await settled, ACK_DECLINED)
		assert.equal(deliveryReceipts(s.port).length, 0)
	} finally {
		s.service.dispose()
	}
})

test('HB-1035 add. 25: a refused history chunk declines the ack', async () => {
	const s = makeService({
		signal: { decryptFromPeer: async () => historyProtoBytes() },
		serviceOptions: { historySyncProcessor: { handleNotification: async () => false } }
	})
	try {
		const [settled] = s.port.inject(encNode({ from: PEER, id: 'H2' }))
		assert.equal(await settled, ACK_DECLINED)
		assert.equal(s.port.sent.filter((node) => node.attrs?.type === 'hist_sync').length, 0)
	} finally {
		s.service.dispose()
	}
})

test('HB-1035 add. 25: a handled history chunk whose marker commit fails declines the ack', async () => {
	const inner = new MemoryMessageStore()
	const store = {
		upsert: async () => {
			throw new Error('store io hiccup')
		},
		get: (chatId, id) => inner.get(chatId, id),
		getInbound: (chatId, id) => inner.getInbound(chatId, id)
	}
	const s = makeService({
		store,
		signal: { decryptFromPeer: async () => historyProtoBytes() },
		serviceOptions: { historySyncProcessor: { handleNotification: async () => true } }
	})
	try {
		const [settled] = s.port.inject(encNode({ from: PEER, id: 'H3' }))
		assert.equal(await settled, ACK_DECLINED)
		assert.equal(s.ev.commitFail.length, 1)
	} finally {
		s.service.dispose()
	}
})

test('HB-1035 add. 25: a failed app-state key share declines the ack', async () => {
	const s = makeService({
		signal: { decryptFromPeer: async () => keyShareProtoBytes() },
		port: {
			noteAppStateSyncKeyShare: async () => {
				throw new Error('key store hiccup')
			}
		}
	})
	try {
		const [settled] = s.port.inject(encNode({ from: PEER, id: 'K1' }))
		assert.equal(await settled, ACK_DECLINED)
		assert.equal(s.ev.commitFail.length, 1)
		assert.equal(deliveryReceipts(s.port).length, 0)
	} finally {
		s.service.dispose()
	}
})

test('HB-1035 add. 25: a newsletter post whose commit fails declines the ack', async () => {
	const store = {
		upsert: async () => {
			throw new Error('store io hiccup')
		},
		get: () => undefined,
		getInbound: () => undefined
	}
	const s = makeService({ store })
	try {
		const [settled] = s.port.inject({
			tag: 'message',
			attrs: { from: CHANNEL, id: 'N1', participant: PEER },
			content: [{ tag: 'plaintext', attrs: {}, content: buildMessageProto({ text: 'channel post' }) }]
		})
		assert.equal(await settled, ACK_DECLINED)
		assert.equal(s.ev.commitFail.length, 1)
		assert.equal(s.ev.upserts.length, 0)
	} finally {
		s.service.dispose()
	}
})

test('HB-1035 add. 25: a signal+bot stanza with a pending payload declines the ack', async () => {
	const s = makeService({
		serviceOptions: { botMessageSecret: async () => undefined }
	})
	try {
		const stanza = encNode({ from: PEER, id: 'B1' }, [
			{ tag: 'msmsg', attrs: {}, content: new Uint8Array([7, 7, 7, 7]) }
		])
		const [first] = s.port.inject(stanza)
		assert.equal(await first, ACK_DECLINED, 'the pending payload declines the ack')
		assert.equal(s.ev.upserts.length, 1, 'the signal half committed and announced')
		assert.equal(deliveryReceipts(s.port).length, 0, 'the delivery receipt stays withheld')

		const [second] = s.port.inject(stanza)
		assert.equal(await second, ACK_DECLINED, 'the redelivery retries the payload and declines again while it stays unopened')
		assert.equal(deliveryReceipts(s.port).length, 0)
	} finally {
		s.service.dispose()
	}
})

test('HB-1035 add. 25: a parse failure is terminal and still acks', async () => {
	const s = makeService({
		signal: { decryptFromPeer: async () => new Uint8Array([0xff, 0xff, 0xff]) }
	})
	try {
		const [settled] = s.port.inject(encNode({ from: PEER, id: 'P1' }))
		assert.equal(await settled, undefined, 'redelivery cannot heal unparseable content')
		assert.equal(s.ev.decryptFail.length, 1)
	} finally {
		s.service.dispose()
	}
})
