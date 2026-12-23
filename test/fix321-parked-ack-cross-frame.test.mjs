// Fix 3.0.21 regression tests — HB-1043 addendum 4 (item 56): a
// parked ack rejection was charged to the next frame under the
// same id when both landed inside one clock millisecond, and the
// next frame's own rejection was swallowed by the surfaced mark.
// Fully offline with a frozen clock.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'

const SELF = '628111@s.whatsapp.net'
const PEER = '628222@s.whatsapp.net'
const tick = (ms = 50) => new Promise((resolve) => setTimeout(resolve, ms))

const makeHarness = () => {
	const bus = new TypedBus()
	const events = []
	bus.on('messages.send-rejected', (payload) => events.push(payload))
	const sent = []
	const handlers = new Map()
	const inner = new MemoryMessageStore()
	const state = { failNextGet: false }
	const store = {
		upsert: (chatId, message) => inner.upsert(chatId, message),
		get: (chatId, id) => {
			if (state.failNextGet) {
				state.failNextGet = false
				throw new Error('store read failed')
			}

			return inner.get(chatId, id)
		},
		getInbound: (chatId, id) => inner.getInbound(chatId, id)
	}
	const signal = {
		encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([1]) }),
		encryptForGroup: async () => new Uint8Array([1]),
		createGroupSession: async () => ({ keyId: 1, distributionMessage: new Uint8Array([1]) }),
		rotateGroupSession: async () => ({ keyId: 2, distributionMessage: new Uint8Array([2]) }),
		processPeerBundle: async () => {},
		decryptFromPeer: async () => new Uint8Array([0x0a, 0]),
		decryptFromGroup: async () => new Uint8Array([0x0a, 0]),
		processGroupDistribution: async () => {},
		resetPeer: async () => {},
		ownPreKeyBundle: async () => ({}),
		identityKeyPair: async () => ({}),
		registrationId: async () => 4242,
		peerSessionInfo: async () => undefined
	}
	const port = {
		signal,
		identity: new IdentityMap(),
		sendNode: (node) => { sent.push(node) }, // fix1983: void ack; push() number is a refused primitive ack
		sendNodeTracked: async (node) => { sent.push(node) }, // fix1983: void ack; push() number is a refused primitive ack
		creds: () => ({ me: { id: SELF } }),
		onNode: (tag, handler) => {
			if (!handlers.has(tag)) {
				handlers.set(tag, new Set())
			}

			handlers.get(tag).add(handler)
			return () => { handlers.get(tag).delete(handler) } // fix2024: void ack; delete() boolean is a refused primitive ack
		}
	}
	const svc = new MessagesService(port, bus, { sleep: async () => {}, now: () => 1700000000000, store })
	svc.start()
	const inject = (node) => {
		for (const handler of [...(handlers.get(node.tag) ?? [])]) {
			handler(node)
		}
	}

	return { svc, sent, events, inject, state }
}

const ackError = (id, code) => ({
	tag: 'ack',
	attrs: { class: 'message', id, from: PEER, t: '1700000000' },
	content: [{ tag: 'error', attrs: { code, text: 'unreachable' } }]
})

test('HB-1043 add. 4: a rejection parked before a same-id re-send is not charged to the new frame', async () => {
	const h = makeHarness()
	await h.svc.send(PEER, { text: 'hello' }, { messageId: 'CF1' })
	// Batch 3.0.26 item 16/43 (HB-1043 addenda 36/37)
	// supersede addendum 4's parking premise: parks are
	// per-frame now, and a lookup that FAILED with no
	// commit in flight surfaces the flushed frame's
	// rejection immediately (an ack stanza is not itself
	// ackable, so no redelivery can be relied on to carry
	// the verdict again) instead of parking it for a
	// commit point that is not coming. Frame 1's verdict
	// therefore surfaces here, under frame 1 — the
	// addendum-4 substance (never charged to frame 2,
	// never swallowed by frame 1's mark) is what the
	// assertions below still pin.
	h.state.failNextGet = true
	h.inject(ackError('CF1', '463'))
	await tick()
	assert.equal(h.svc.deadLetters().length, 1, 'addendum 37: the failed lookup surfaces frame 1\u2019s rejection at once')

	// The legitimate identical re-send flushes and commits inside
	// the same frozen millisecond.
	await h.svc.send(PEER, { text: 'hello' }, { messageId: 'CF1' })
	await tick()
	// Frame 2's own error ack.
	h.inject(ackError('CF1', '479'))
	await tick(80)
	assert.equal(h.events.length, 2, 'both frames surface their own rejection')
	assert.deepEqual(h.events.map((event) => event.stanzaCode), ['463', '479'])
	assert.equal(h.svc.deadLetters().length, 2, 'two rejected frames, two dead letters')
	h.svc.dispose()
})

test('HB-1043 add. 4 control: a rejection settled before the re-send still surfaces per frame', async () => {
	const h = makeHarness()
	await h.svc.send(PEER, { text: 'hello' }, { messageId: 'CF2' })
	h.inject(ackError('CF2', '463'))
	await tick()
	assert.equal(h.svc.deadLetters().length, 1)
	await h.svc.send(PEER, { text: 'hello' }, { messageId: 'CF2' })
	h.inject(ackError('CF2', '479'))
	await tick(80)
	assert.equal(h.events.length, 2)
	assert.equal(h.svc.deadLetters().length, 2)
	h.svc.dispose()
})
