// Fix 3.0.25 regression tests — HB-609 addendum 88:
// the media-retry <rmr> candidate loop stopped at the
// first candidate that contributed anything. An
// attrs-only first <rmr> buried the second candidate's
// rmrData, and a data-only first buried the second's
// attributes — the media-update went out missing half
// of what the stanza carried. Contributions now merge
// across candidates until attributes and data are both
// collected. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'

const SELF = '628111@s.whatsapp.net'
const PEER = '628222@s.whatsapp.net'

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

const mediaRetryNode = (id, rmrChildren) => ({
	tag: 'receipt',
	attrs: { from: PEER, id, type: 'mediaretry' },
	content: rmrChildren
})

test('HB-609 add. 88: an attrs-only first <rmr> no longer buries the second candidate\'s data', async () => {
	const s = makeService()
	s.port.inject(
		mediaRetryNode('M1', [
			{ tag: 'rmr', attrs: { jid: PEER, t: '1700000000' } },
			{ tag: 'rmr', attrs: {}, content: new Uint8Array([1, 2, 3]) }
		])
	)
	await waitFor(() => s.ev.mediaUpdates.length === 1, 'media update surfaces')
	assert.equal(s.ev.mediaUpdates[0].jid, PEER)
	assert.deepEqual([...s.ev.mediaUpdates[0].rmrData], [1, 2, 3])
	s.service.dispose()
})

test('HB-609 add. 88: a data-only first <rmr> no longer buries the second candidate\'s attributes', async () => {
	const s = makeService()
	s.port.inject(
		mediaRetryNode('M2', [
			{ tag: 'rmr', attrs: {}, content: new Uint8Array([4, 5]) },
			{ tag: 'rmr', attrs: { jid: PEER } }
		])
	)
	await waitFor(() => s.ev.mediaUpdates.length === 1, 'media update surfaces')
	assert.deepEqual([...s.ev.mediaUpdates[0].rmrData], [4, 5])
	assert.equal(s.ev.mediaUpdates[0].jid, PEER)
	s.service.dispose()
})
