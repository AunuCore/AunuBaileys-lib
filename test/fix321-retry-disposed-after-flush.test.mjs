// Fix 3.0.21 regression tests — HB-614 addendum 18 (item 58): a
// retry-receipt re-send whose frame had already flushed had its
// cap charge refunded when dispose landed after the flush, so a
// peer drew one extra re-send past the cap after a restart.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { MessagesService } from '../dist/esm/services/messages.js'

const SELF = '628111@s.whatsapp.net'
const PEER = '628222@s.whatsapp.net'
const tick = (ms = 50) => new Promise((resolve) => setTimeout(resolve, ms))

const makeHarness = () => {
	const bus = new TypedBus()
	const events = []
	bus.on('messages.retry-not-found', (payload) => events.push(payload))
	const sent = []
	const handlers = new Map()
	const state = { gate: undefined, release: undefined }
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
		sendNodeTracked: async (node) => {
			sent.push(node)
			if (state.gate !== undefined) {
				await state.gate
			}
		},
		creds: () => ({ me: { id: SELF } }),
		onNode: (tag, handler) => {
			if (!handlers.has(tag)) {
				handlers.set(tag, new Set())
			}

			handlers.get(tag).add(handler)
			return () => { handlers.get(tag).delete(handler) } // fix2024: void ack; delete() boolean is a refused primitive ack
		}
	}
	const svc = new MessagesService(port, bus, { sleep: async () => {} })
	svc.start()
	const inject = (node) => {
		for (const handler of [...(handlers.get(node.tag) ?? [])]) {
			handler(node)
		}
	}

	return { svc, sent, events, inject, state }
}

const retryReceipt = (id) => ({
	tag: 'receipt',
	attrs: { type: 'retry', from: PEER, id },
	content: [{ tag: 'retry', attrs: { count: '1' } }]
})
const frames = (h) => h.sent.filter((node) => node.tag === 'message' && node.attrs.to === PEER)

test('HB-614 add. 18: a re-send flushed before dispose keeps its cap charge across the restart', async () => {
	const h = makeHarness()
	await h.svc.send(PEER, { text: 'hello' }, { messageId: 'DF1' })
	assert.equal(frames(h).length, 1)

	// The re-send's tracked flush is gated; dispose lands while it
	// is in flight, then the frame flushes.
	h.state.gate = new Promise((resolve) => {
		h.state.release = resolve
	})
	h.inject(retryReceipt('DF1'))
	for (let waited = 0; frames(h).length < 2 && waited < 50; waited += 1) {
		await tick(5)
	}

	assert.equal(frames(h).length, 2, 'the re-send frame is in the tracked flush')
	h.svc.dispose()
	h.state.release()
	h.state.gate = undefined
	await tick(80)
	h.svc.start()

	// Four more receipts are answered (charges 2-5); the fifth
	// post-restart receipt hits the cap.
	for (let index = 0; index < 5; index += 1) {
		h.inject(retryReceipt('DF1'))
		await tick()
	}

	assert.equal(frames(h).length, 6, 'one initial frame plus five re-sends in total, no extra past the cap')
	const limits = h.events.filter((event) => event.reason === 'retry-limit')
	assert.equal(limits.length, 1, 'the cap binds at five re-sends')
	h.svc.dispose()
})

test('HB-614 add. 18 control: without the dispose the same burst caps at five re-sends', async () => {
	const h = makeHarness()
	await h.svc.send(PEER, { text: 'hello' }, { messageId: 'DF2' })
	for (let index = 0; index < 6; index += 1) {
		h.inject(retryReceipt('DF2'))
		await tick()
	}

	assert.equal(frames(h).length, 6)
	assert.equal(h.events.filter((event) => event.reason === 'retry-limit').length, 1)
	h.svc.dispose()
})
