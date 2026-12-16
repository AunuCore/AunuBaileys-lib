// Fix 3.0.25 regression tests — HB-1004 addenda
// 295/296: pinnedAttr pinned per name, not per map —
// a node whose attrs getter flipped between two maps
// ({id M1, from PEER} then {id M2, from THIRD})
// produced a media-retry update pairing M1 with
// THIRD, a combination no single map ever stated.
// Attribute reads now pin one snapshot of the attrs
// map per node. And the media-retry shape probes
// (Array.isArray, instanceof) threw on revoked
// proxies between guarded reads, dropping the whole
// update; the probes are now guarded intrinsics and
// the update still emits. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'

const SELF = '628111@s.whatsapp.net'
const PEER = '628222@s.whatsapp.net'
const THIRD = '628333@s.whatsapp.net'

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

const makeService = () => {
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
	const bus = new TypedBus()
	const ev = { mediaUpdates: [] }
	bus.on('messages.media-update', (event) => ev.mediaUpdates.push(event.updates[0]))
	const service = new MessagesService(port, bus, { sleep: async () => {}, store: new MemoryMessageStore(), lockTimeoutMs: 50 })
	service.start()
	return { port, ev, service }
}

test('HB-1004 add. 295: a flipping attrs map cannot fabricate an id/chat pair', async () => {
	const s = makeService()
	let accesses = 0
	const node = { tag: 'receipt', content: [{ tag: 'rmr', attrs: {}, content: new Uint8Array([1]) }] }
	Object.defineProperty(node, 'attrs', {
		enumerable: true,
		get() {
			accesses += 1
			return accesses <= 2
				? { from: PEER, id: 'M1', type: 'mediaretry' }
				: { from: THIRD, id: 'M2', type: 'mediaretry' }
		}
	})
	s.port.inject(node)
	await waitFor(() => s.ev.mediaUpdates.length === 1, 'media update surfaces')
	assert.equal(s.ev.mediaUpdates[0].id, 'M1')
	assert.equal(s.ev.mediaUpdates[0].chatId, PEER)
	s.service.dispose()
})

test('HB-1004 add. 296: a revoked-proxy receipt content still emits the media update', async () => {
	const s = makeService()
	const { proxy, revoke } = Proxy.revocable([], {})
	revoke()
	s.port.inject({ tag: 'receipt', attrs: { from: PEER, id: 'M3', type: 'mediaretry' }, content: proxy })
	await waitFor(() => s.ev.mediaUpdates.length === 1, 'media update surfaces')
	assert.equal(s.ev.mediaUpdates[0].id, 'M3')
	s.service.dispose()
})

test('HB-1004 add. 296: a revoked-proxy rmr content drops only the data, never the update', async () => {
	const s = makeService()
	const { proxy, revoke } = Proxy.revocable(new Uint8Array([1, 2, 3]), {})
	revoke()
	s.port.inject({
		tag: 'receipt',
		attrs: { from: PEER, id: 'M4', type: 'mediaretry' },
		content: [{ tag: 'rmr', attrs: { jid: PEER }, content: proxy }]
	})
	await waitFor(() => s.ev.mediaUpdates.length === 1, 'media update surfaces')
	assert.equal(s.ev.mediaUpdates[0].jid, PEER)
	assert.equal(s.ev.mediaUpdates[0].rmrData, undefined)
	s.service.dispose()
})
