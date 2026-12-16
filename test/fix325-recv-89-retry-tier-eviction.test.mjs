// Fix 3.0.25 regression tests — HB-609 addendum 87:
// the retry-receipt stamp map and the base-key snapshot
// map evicted silently at their caps. After a flood of
// distinct message ids, an evicted stamp restarted at
// 1 — the answering peer's base-key guard compares
// counts, so a restarted count read as a fresh request
// and the guard's snapshot/compare discipline broke.
// Both maps now carry a second mirror tier: an evicted
// entry survives there and its count continues.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { SignalError } from '../dist/esm/kernel/errors.js'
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
		decryptFromPeer: async () => {
			throw new SignalError('no-session', 'no session for peer')
		},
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
	const service = new MessagesService(port, bus, { sleep: async () => {}, store: new MemoryMessageStore(), lockTimeoutMs: 50 })
	service.start()
	return { port, service }
}

const peerNode = (id) => ({
	tag: 'message',
	attrs: { from: PEER, id },
	content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: new Uint8Array([9, 9]) }]
})

const retryCountOf = (port, id) => {
	const receipts = port.sent.filter((node) => node.tag === 'receipt' && node.attrs?.type === 'retry' && node.attrs?.id === id)
	const last = receipts[receipts.length - 1]
	if (last === undefined) {
		return undefined
	}

	const retry = (last.content ?? []).find((child) => child.tag === 'retry')
	return retry?.attrs?.count
}

test('HB-609 add. 87: a retry stamp survives tier eviction and continues its count', async () => {
	const s = makeService()
	// One past the stamp cap (1000): the first id's stamp
	// is evicted from the primary tier by the flood.
	for (let index = 0; index <= 1000; index += 1) {
		const [settled] = s.port.inject(peerNode(`M${index}`))
		await settled
	}

	assert.equal(retryCountOf(s.port, 'M0'), '1')
	const [again] = s.port.inject(peerNode('M0'))
	await again
	assert.equal(retryCountOf(s.port, 'M0'), '2', 'the evicted stamp continues from the mirror tier, not from 1')
	s.service.dispose()
})
