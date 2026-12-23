// Fix 3.0.24 regression tests — HB-698 addendum 37: a
// history chunk committed in the dispose window owed its
// announce to the redelivery, but the discharge sent only
// the delivery receipt and the upsert — never the
// hist_sync receipt or the core resync trigger, and its
// "discharged" verdict shut the dedup branch's hist_sync
// retry for good. The chunk sat committed with no sync
// progress ack. The signal-kind discharge now draws both,
// exactly as the original delivery would have. Offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { ProtoWriter } from '../dist/esm/kernel/session/index.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'

const SELF = '628111@s.whatsapp.net'
const PEER = '628222@s.whatsapp.net'

const pub = (fill) => {
	const out = new Uint8Array(33)
	out[0] = 5
	out.fill(fill, 1)
	return out
}

const historyProtoBytes = () => {
	const notification = new ProtoWriter().varintField(6, 3).varintField(7, 80).finish()
	const protocol = new ProtoWriter().varintField(2, 5).bytesField(6, notification).finish()
	return new ProtoWriter().bytesField(12, protocol).finish()
}

const makeService = (opts = {}) => {
	const signal = {
		encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([1]) }),
		encryptForGroup: async () => new Uint8Array([1]),
		createGroupSession: async () => ({ keyId: 1, distributionMessage: new Uint8Array([1]) }),
		processPeerBundle: async () => {},
		decryptFromPeer: opts.decryptFromPeer ?? (async () => historyProtoBytes()),
		decryptFromGroup: async () => historyProtoBytes(),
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
		historyCommits: 0,
		noteHistorySyncCommitted() {
			this.historyCommits += 1
		},
		sendNode(node) {
			this.sent.push(node)
		},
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
	const bus = new TypedBus()
	const ev = { upserts: [] }
	bus.on('messages.upsert', (event) => ev.upserts.push(event))
	const service = new MessagesService(port, bus, {
		sleep: async () => {},
		store: opts.store ?? new MemoryMessageStore()
	})
	service.start()
	return { port, ev, service }
}

const stanza = (id) => ({
	tag: 'message',
	attrs: { from: PEER, id },
	content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: new Uint8Array([9, 9, 9]) }]
})
const histSyncReceipts = (port) => port.sent.filter((node) => node.tag === 'receipt' && node.attrs?.type === 'hist_sync')
const deliveryReceipts = (port) => port.sent.filter((node) => node.tag === 'receipt' && node.attrs?.type === undefined)

test('HB-698 add. 37: a history chunk committed in the dispose window draws hist_sync on discharge', async () => {
	const inner = new MemoryMessageStore()
	let service
	let disposeArmed = true
	const store = {
		upsert: async (chatId, message) => {
			if (disposeArmed) {
				disposeArmed = false
				service.dispose()
			}

			inner.upsert(chatId, message)
		},
		get: (chatId, id) => inner.get(chatId, id),
		getInbound: (chatId, id) => inner.getInbound(chatId, id)
	}
	const s = makeService({ store })
	service = s.service
	try {
		// First delivery: the commit lands while dispose()
		// is in force, so the announce is owed, not sent.
		const [first] = s.port.inject(stanza('HIST-D1'))
		await first
		assert.equal(histSyncReceipts(s.port).length, 0, 'no hist_sync from the disposed run')
		assert.equal(s.ev.upserts.length, 0, 'no upsert from the disposed run')
		assert.ok(inner.get(PEER, 'HIST-D1'), 'the chunk committed durably')

		// Restart and redeliver: the discharge announces the
		// committed chunk — delivery receipt, hist_sync,
		// resync trigger, upsert.
		s.service.start()
		const [second] = s.port.inject(stanza('HIST-D1'))
		await second
		assert.equal(deliveryReceipts(s.port).length, 1, 'the discharge sends the delivery receipt')
		assert.equal(histSyncReceipts(s.port).length, 1, 'the discharge sends the hist_sync receipt')
		assert.equal(histSyncReceipts(s.port)[0].attrs.to, PEER)
		assert.equal(s.port.historyCommits, 1, 'the core resync trigger fires')
		assert.equal(s.ev.upserts.length, 1, 'the owed upsert is announced')

		// A further redelivery is ordinary dedup: the
		// hist_sync marks stand, nothing re-sends.
		const [third] = s.port.inject(stanza('HIST-D1'))
		await third
		assert.equal(histSyncReceipts(s.port).length, 1, 'hist_sync is not re-sent once confirmed')
		assert.equal(s.port.historyCommits, 1)
	} finally {
		s.service.dispose()
	}
})

test('HB-698 add. 37: an ordinary message committed in the dispose window discharges without hist_sync', async () => {
	const inner = new MemoryMessageStore()
	let service
	let disposeArmed = true
	const store = {
		upsert: async (chatId, message) => {
			if (disposeArmed) {
				disposeArmed = false
				service.dispose()
			}

			inner.upsert(chatId, message)
		},
		get: (chatId, id) => inner.get(chatId, id),
		getInbound: (chatId, id) => inner.getInbound(chatId, id)
	}
	const s = makeService({ store, decryptFromPeer: async () => buildMessageProto({ text: 'ordinary' }) })
	service = s.service
	try {
		const [first] = s.port.inject(stanza('TXT-D1'))
		await first
		s.service.start()
		const [second] = s.port.inject(stanza('TXT-D1'))
		await second
		assert.equal(deliveryReceipts(s.port).length, 1)
		assert.equal(histSyncReceipts(s.port).length, 0, 'no hist_sync for ordinary content')
		assert.equal(s.port.historyCommits, 0)
		assert.equal(s.ev.upserts.length, 1)
	} finally {
		s.service.dispose()
	}
})
