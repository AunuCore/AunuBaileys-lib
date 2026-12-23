// fix325-coord17-ack-frame-misattribution.test.mjs —
// batch 3.0.25 COORD17 item 427 (HB-1043 addendum 28):
// an ack stanza carries no frame identity, so a late
// error ack for frame 1 arriving after the host's resend
// (frame 2, accepted with a clean ack) was stamped with
// frame 2 and surfaced as a false send-rejected + dead
// letter for a delivered message. A clean ack now records
// the flush count it accepted; an error ack stamped at
// or below it names a superseded frame and retires.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'

const SELF = '628111@s.whatsapp.net'
const PEER = '628222@s.whatsapp.net'
const tick = (ms = 60) => new Promise((resolve) => setTimeout(resolve, ms))

const makeHarness = () => {
	const bus = new TypedBus()
	const events = []
	bus.on('messages.send-rejected', (payload) => events.push(payload))
	const sent = []
	const handlers = new Map()
	const signal = {
		encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([1]) }),
		encryptForGroup: async () => new Uint8Array([1]),
		createGroupSession: async () => ({ keyId: 1, distributionMessage: new Uint8Array([1]) }),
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
		sendNode: (node) => { sent.push(node) }, // fix1983: void ack (push number is a refused primitive ack)
		sendNodeTracked: async (node) => { sent.push(node) }, // fix1983: void ack (push number is a refused primitive ack)
		creds: () => ({ me: { id: SELF } }),
		onNode: (tag, handler) => {
			if (!handlers.has(tag)) {
				handlers.set(tag, new Set())
			}

			handlers.get(tag).add(handler)
			return () => { handlers.get(tag).delete(handler) } // fix2024: void ack (delete boolean is a refused primitive ack)
		}
	}
	const svc = new MessagesService(port, bus, { sleep: async () => {}, store: new MemoryMessageStore() })
	svc.start()
	const inject = (node) => {
		for (const handler of [...(handlers.get(node.tag) ?? [])]) {
			handler(node)
		}
	}

	return { svc, sent, events, inject }
}

const ackClean = (id) => ({
	tag: 'ack',
	attrs: { class: 'message', id, from: PEER, t: '1700000000' },
	content: []
})
const ackError = (id, code) => ({
	tag: 'ack',
	attrs: { class: 'message', id, from: PEER, t: '1700000000' },
	content: [{ tag: 'error', attrs: { code, text: 'unreachable' } }]
})

test('item 427: a late error ack for a superseded frame does not reject the accepted resend', async () => {
	const h = makeHarness()
	try {
		await h.svc.send(PEER, { text: 'hello' }, { messageId: 'AF1' })
		// The host resends the same id (frame 2) after a
		// send-timeout verdict; frame 2 is accepted.
		await h.svc.send(PEER, { text: 'hello' }, { messageId: 'AF1' })
		h.inject(ackClean('AF1'))
		await tick()
		// Frame 1's error ack arrives late.
		h.inject(ackError('AF1', '463'))
		await tick(100)
		assert.equal(h.events.length, 0, 'no send-rejected for the accepted frame')
		assert.equal(h.svc.deadLetters().length, 0, 'no dead letter for the accepted frame')
	} finally {
		h.svc.dispose()
	}
})

test('item 427 control: without a clean ack the error ack still surfaces', async () => {
	const h = makeHarness()
	try {
		await h.svc.send(PEER, { text: 'hello' }, { messageId: 'AF2' })
		await h.svc.send(PEER, { text: 'hello' }, { messageId: 'AF2' })
		h.inject(ackError('AF2', '463'))
		await tick(100)
		assert.equal(h.events.length, 1, 'the rejection surfaces')
		assert.equal(h.svc.deadLetters().length, 1)
	} finally {
		h.svc.dispose()
	}
})

test('item 427 control: an error ack for a frame flushed after the clean ack still surfaces', async () => {
	const h = makeHarness()
	try {
		await h.svc.send(PEER, { text: 'hello' }, { messageId: 'AF3' })
		h.inject(ackClean('AF3'))
		await tick()
		// A new frame flushes after the acceptance; its
		// own error ack names it and must surface.
		await h.svc.send(PEER, { text: 'hello' }, { messageId: 'AF3' })
		h.inject(ackError('AF3', '479'))
		await tick(100)
		assert.equal(h.events.length, 1, 'the newer frame rejection surfaces')
		assert.equal(h.events[0].stanzaCode, '479')
		assert.equal(h.svc.deadLetters().length, 1)
	} finally {
		h.svc.dispose()
	}
})
