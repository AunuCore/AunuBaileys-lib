// Fix 3.0.25 regression tests — HB-1004 addendum 290:
// validatedStoredRecord checked a store record's shape
// but not its field domains — a record with a negative
// timestamp, a viewOnce outside its enum, or a
// non-boolean flag was trusted as a real message and
// drove resends, deletes, and receipts. Out-of-domain
// fields now read as no record at all. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MessagesService } from '../dist/esm/services/messages.js'

const SELF = '628111@s.whatsapp.net'
const PEER = '628222@s.whatsapp.net'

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

const makeService = (record) => {
	const signal = {
		encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([1]) }),
		encryptForGroup: async () => new Uint8Array([1]),
		createGroupSession: async () => ({ keyId: 1, distributionMessage: new Uint8Array([1]) }),
		processPeerBundle: async () => {},
		decryptFromPeer: async () => buildMessageProto({ text: 'hi' }),
		decryptFromGroup: async () => buildMessageProto({ text: 'g' }),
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
	const store = {
		get: (chatId, id) => (chatId === PEER && id === 'M1' ? record : undefined),
		getInbound: () => undefined,
		upsert: () => {}
	}
	const bus = new TypedBus()
	const service = new MessagesService(port, bus, { sleep: async () => {}, store, lockTimeoutMs: 50 })
	service.start()
	return { port, service }
}

const retryReceipt = () => ({
	tag: 'receipt',
	attrs: { type: 'retry', from: PEER, id: 'M1' },
	content: [{ tag: 'retry', attrs: { count: '1' } }]
})

const outbound = (extra = {}) => ({ id: 'M1', chatId: PEER, fromMe: true, from: SELF, timestamp: 1700000000, content: { text: 'ours' }, ...extra })

const resends = (port) => port.sent.filter((node) => node.tag === 'message')

test('HB-1004 add. 290: a record with a negative timestamp drives no resend', async () => {
	const s = makeService(outbound({ timestamp: -5 }))
	const [settled] = s.port.inject(retryReceipt())
	await settled
	await settle(50)
	assert.equal(resends(s.port).length, 0)
	s.service.dispose()
})

test('HB-1004 add. 290: a record with an out-of-enum viewOnce drives no resend', async () => {
	const s = makeService(outbound({ viewOnce: 'bogus' }))
	const [settled] = s.port.inject(retryReceipt())
	await settled
	await settle(50)
	assert.equal(resends(s.port).length, 0)
	s.service.dispose()
})

test('HB-1004 add. 290 control: a sound record still resends', async () => {
	const s = makeService(outbound())
	const [settled] = s.port.inject(retryReceipt())
	await settled
	await settle(50)
	assert.ok(resends(s.port).length >= 1)
	s.service.dispose()
})
