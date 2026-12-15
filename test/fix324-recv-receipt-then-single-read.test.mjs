// Fix 3.0.24 regression tests — HB-676 addendum 114:
// sendReceiptNode pre-checked `typeof result.then` and
// adoption read `then` a second time. A flipping getter
// (function first, undefined second) made adoption
// resolve the plain value: the handoff was "confirmed",
// the receipt/hist_sync dedup marks locked in, and the
// thenable that would have rejected was never invoked —
// a failed receipt was never retried on redelivery. The
// caller side now pins the single read into adoption
// (the kernel slice keeps its own single-read discipline,
// HB-676 addendum 81). The readMessages seams take the
// same pin. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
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

/** A thenable whose `then` getter flips: a rejecting function on the first read, undefined after. */
const flippingRejectingThenable = (state) => {
	const thenable = {}
	Object.defineProperty(thenable, 'then', {
		get() {
			state.reads += 1
			if (state.reads === 1) {
				return (_onFulfilled, onRejected) => {
					state.calls += 1
					onRejected(new Error('handoff failed'))
				}
			}

			return undefined
		}
	})
	return thenable
}

const makeService = (opts = {}) => {
	const signal = {
		encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([1]) }),
		encryptForGroup: async () => new Uint8Array([1]),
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
		peerSessionInfo: async () => undefined
	}
	const port = {
		signal,
		identity: new IdentityMap(),
		sent: [],
		handlers: new Map(),
		sendNode: opts.sendNode ?? function (node) {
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
	const ev = { receiptFail: [] }
	bus.on('messages.receipt-failed', (event) => ev.receiptFail.push(event))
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
const settle = () => new Promise((resolve) => setTimeout(resolve, 20))

test('HB-676 add. 114: a flipping receipt thenable surfaces its rejection and the redelivery re-sends', async () => {
	const flip = { reads: 0, calls: 0 }
	let sends = 0
	const sent = []
	const s = makeService({
		sendNode(node) {
			sent.push(node)
			sends += 1
			if (sends === 1) {
				return flippingRejectingThenable(flip)
			}

			return undefined
		}
	})
	try {
		const [first] = s.port.inject(stanza('F1'))
		await first
		await settle()
		assert.equal(flip.calls, 1, 'the pinned then was actually invoked')
		assert.equal(s.ev.receiptFail.length, 1, 'the handoff rejection surfaces')
		assert.equal(sent.filter((node) => node.tag === 'receipt').length, 1)

		// The receipt was never confirmed, so the redelivery
		// dedup branch re-sends it instead of swallowing.
		const [second] = s.port.inject(stanza('F1'))
		await second
		await settle()
		assert.equal(sent.filter((node) => node.tag === 'receipt').length, 2, 'the failed receipt is retried on redelivery')
	} finally {
		s.service.dispose()
	}
})

test('HB-676 add. 114: a flipping store thenable still answers the read receipt', async () => {
	const inner = new MemoryMessageStore()
	let flipArmed = false
	const flip = { reads: 0, calls: 0 }
	const store = {
		upsert: (chatId, message) => inner.upsert(chatId, message),
		get: (chatId, id) => {
			if (!flipArmed) {
				return inner.get(chatId, id)
			}

			const record = inner.get(chatId, id)
			const thenable = {}
			Object.defineProperty(thenable, 'then', {
				get() {
					flip.reads += 1
					if (flip.reads === 1) {
						return (onFulfilled) => {
							flip.calls += 1
							onFulfilled(record)
						}
					}

					return undefined
				}
			})
			return thenable
		},
		getInbound: (chatId, id) => store.get(chatId, id)
	}
	const s = makeService({ store })
	try {
		const [settled] = s.port.inject(stanza('F2'))
		await settled
		assert.ok(inner.get(PEER, 'F2'), 'the message committed')
		s.port.sent.length = 0

		flipArmed = true
		const sentCount = await s.service.readMessages(PEER, ['F2'])
		assert.equal(flip.calls, 1, 'the pinned store then was invoked')
		assert.equal(sentCount, 1, 'the read receipt counts as sent')
		assert.equal(
			s.port.sent.filter((node) => node.tag === 'receipt' && node.attrs?.type === 'read').length,
			1,
			'the read receipt left'
		)
	} finally {
		s.service.dispose()
	}
})
