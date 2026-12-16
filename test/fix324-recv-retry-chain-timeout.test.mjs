// Fix 3.0.24 regression tests — HB-885 addendum 5 and
// HB-1043 addendum 7: store lookups on the retry-receipt
// chain and in the server-ack handler had no time bound.
// One store get that never settled wedged a peer's whole
// retry-receipt chain forever, and ack handlers piled up
// behind theirs with the server's rejection never
// surfacing. Both lookups now run under the service time
// bound: the retry hop takes its store-failure path (cap
// uncharged) and the chain moves on; the ack lookup
// parks the rejection for the commit point. The chain
// hop itself is bounded as the second line. Offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { ACK_DECLINED } from '../dist/esm/client/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'

const SELF = '628111@s.whatsapp.net'
const PEER = '628222@s.whatsapp.net'

const pub = (fill) => {
	const out = new Uint8Array(33)
	out[0] = 5
	out.fill(fill, 1)
	return out
}

const makeService = (store) => {
	const signal = {
		encryptForPeer: async (_peerId, protoBytes) => ({ kind: 'msg', body: new Uint8Array(protoBytes) }),
		encryptForGroup: async () => new Uint8Array([1]),
		createGroupSession: async () => ({ keyId: 1, distributionMessage: new Uint8Array([1]) }),
		processPeerBundle: async () => {},
		decryptFromPeer: async () => new Uint8Array([0x0a, 0]),
		decryptFromGroup: async () => new Uint8Array([0x0a, 0]),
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
	const ev = { retryStoreFail: [], retryNotFound: [], receiptFail: [], sendRejected: [] }
	bus.on('messages.retry-store-failed', (event) => ev.retryStoreFail.push(event))
	bus.on('messages.retry-not-found', (event) => ev.retryNotFound.push(event))
	bus.on('messages.receipt-failed', (event) => ev.receiptFail.push(event))
	bus.on('messages.send-rejected', (event) => ev.sendRejected.push(event))
	const service = new MessagesService(port, bus, { sleep: async () => {}, store, lockTimeoutMs: 40 })
	service.start()
	return { port, ev, service }
}

const retryReceipt = (id) => ({
	tag: 'receipt',
	attrs: { type: 'retry', from: PEER, id },
	content: [{ tag: 'retry', attrs: { count: '1' } }]
})
const ackError = (id) => ({
	tag: 'ack',
	attrs: { class: 'message', id, from: PEER, t: '1700000000' },
	content: [{ tag: 'error', attrs: { code: '463', text: 'unreachable' } }]
})
const settle = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms))

test('HB-885 add. 5: a never-settling store lookup times out and the retry chain moves on', async () => {
	const inner = new MemoryMessageStore()
	let hang = true
	const store = {
		upsert: (chatId, message) => inner.upsert(chatId, message),
		get: (chatId, id) => (hang ? new Promise(() => {}) : inner.get(chatId, id)),
		getInbound: (chatId, id) => (hang ? new Promise(() => {}) : inner.getInbound(chatId, id))
	}
	const s = makeService(store)
	try {
		const [first] = s.port.inject(retryReceipt('R1'))
		const firstVerdict = await Promise.race([first, settle(1000).then(() => 'still-hung')])
		assert.notEqual(firstVerdict, 'still-hung', 'the wedged hop settles at the bound')
		assert.equal(s.ev.retryStoreFail.length, 1, 'the timeout takes the store-failure path')
		assert.equal(s.ev.retryStoreFail[0].code, 'messages/store-lookup-timeout')

		// The chain is free: the next receipt from the same
		// peer is processed instead of queueing forever.
		hang = false
		const [second] = s.port.inject(retryReceipt('R2'))
		await second
		assert.equal(s.ev.retryNotFound.length, 1, 'the following receipt reaches its verdict')
		assert.equal(s.ev.retryNotFound[0].messageId, 'R2')
	} finally {
		s.service.dispose()
	}
})

test('HB-1043 add. 7 + add. 37: a never-settling ack lookup surfaces the orphaned rejection at the bound', async () => {
	const inner = new MemoryMessageStore()
	let hang = false
	const store = {
		upsert: (chatId, message) => inner.upsert(chatId, message),
		get: (chatId, id) => (hang ? new Promise(() => {}) : inner.get(chatId, id)),
		getInbound: (chatId, id) => (hang ? new Promise(() => {}) : inner.getInbound(chatId, id))
	}
	const s = makeService(store)
	try {
		await s.service.send(PEER, { text: 'hello' }, { messageId: 'ACK-T1' })
		hang = true
		const [settled] = s.port.inject(ackError('ACK-T1'))
		const verdict = await Promise.race([settled, settle(1000).then(() => 'still-hung')])
		assert.notEqual(verdict, 'still-hung', 'the ack handler settles at the bound')
		// HB-1043 addendum 37: ack stanzas are not
		// redelivered, so a rejection parked behind a
		// lookup that never answered had no consumer
		// and the verdict vanished silently. The
		// orphaned rejection surfaces at the bound
		// instead of parking.
		assert.equal(s.ev.sendRejected.length, 1, 'the orphaned rejection surfaces at the bound')
		assert.equal(s.ev.sendRejected[0].code, 'messages/server-rejected')
		assert.equal(s.service.deadLetters().length, 1)

		// A repeated ack records nothing twice.
		hang = false
		const [again] = s.port.inject(ackError('ACK-T1'))
		await again
		assert.equal(s.ev.sendRejected.length, 1, 'the repeated ack surfaces nothing twice')
		assert.equal(s.service.deadLetters().length, 1)
	} finally {
		s.service.dispose()
	}
})

test('HB-885 add. 5: a healthy retry receipt still answers not-in-store', async () => {
	const s = makeService(new MemoryMessageStore())
	try {
		const [settled] = s.port.inject(retryReceipt('R-OK'))
		assert.equal(await settled, undefined)
		assert.equal(s.ev.retryNotFound.length, 1)
		assert.equal(s.ev.retryStoreFail.length, 0)
		assert.equal(s.ev.receiptFail.length, 0)
		void ACK_DECLINED
	} finally {
		s.service.dispose()
	}
})
