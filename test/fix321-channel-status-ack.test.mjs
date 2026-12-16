// fix321-channel-status-ack.test.mjs — batch 3.0.21 item 76
// HB-1051: ChannelStatusReceiver never acked a decoded channel
// status, so the server redelivered it and every redelivery emitted
// a duplicate event. A decoded status is now acked after its emit,
// and a bounded dedupe on (channelJid, id) keeps redeliveries to
// one event (still acked, so redelivery stops).
// Amended batch 3.0.25 (HB-1051 addendum 2): the receiver
// awaits the emit before acking, so emits/acks land a tick
// after emitStatus — assertions flush first. Behaviour is
// not loosened: same single emit, same acks, now ordered
// after the emit settles.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { ChannelStatusReceiver } from '../dist/esm/services/newsletter-status.js'

const CHANNEL = '120363000000000001@newsletter'

const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })

const makePort = () => {
	const handlers = new Map()
	const sent = []
	return {
		sent,
		emitStatus(stanza) {
			handlers.get('status')?.(stanza)
		},
		onNode(tag, handler) {
			handlers.set(tag, handler)
			return () => handlers.delete(tag)
		},
		sendNode(stanza) {
			sent.push(stanza)
		},
		query: async () => ({ tag: 'iq', attrs: { type: 'result' }, content: [] }),
		state: () => 'open',
		creds: () => undefined,
		signal: undefined,
		identity: undefined
	}
}

const flush = async () => {
	await new Promise((resolve) => setImmediate(resolve))
	await new Promise((resolve) => setImmediate(resolve))
}

const statusStanza = (id, from = CHANNEL) =>
	node('status', { from, id, type: 'text', t: '1700000002' }, [node('plaintext', {}, buildMessageProto({ text: 'Status kanal' }))])

test('HB-1051: a decoded channel status is emitted once and acked', async () => {
	const port = makePort()
	const bus = new TypedBus()
	const events = []
	bus.on('newsletter.channel-status', (payload) => events.push(payload))
	const receiver = new ChannelStatusReceiver(port, bus)
	receiver.start()
	port.emitStatus(statusStanza('ST-1'))
	await flush()
	assert.equal(events.length, 1)
	assert.equal(port.sent.length, 1)
	assert.deepEqual(port.sent[0], { tag: 'ack', attrs: { class: 'status', id: 'ST-1', to: CHANNEL, type: 'text' } })
	receiver.dispose()
})

test('HB-1051: a redelivered status emits no duplicate but is acked again', async () => {
	const port = makePort()
	const bus = new TypedBus()
	const events = []
	bus.on('newsletter.channel-status', (payload) => events.push(payload))
	const receiver = new ChannelStatusReceiver(port, bus)
	receiver.start()
	port.emitStatus(statusStanza('ST-1'))
	await flush()
	port.emitStatus(statusStanza('ST-1'))
	await flush()
	assert.equal(events.length, 1)
	assert.equal(port.sent.length, 2)
	port.emitStatus(statusStanza('ST-2'))
	await flush()
	assert.equal(events.length, 2)
	assert.equal(port.sent.length, 3)
	receiver.dispose()
})

test('HB-1051: a non-channel status still takes the ack path without an event (control)', () => {
	const port = makePort()
	const bus = new TypedBus()
	const events = []
	bus.on('newsletter.channel-status', (payload) => events.push(payload))
	const receiver = new ChannelStatusReceiver(port, bus)
	receiver.start()
	port.emitStatus(node('status', { from: '6281234567890@s.whatsapp.net', id: 'ST-9', type: 'text' }, []))
	assert.equal(events.length, 0)
	assert.equal(port.sent.length, 1)
	receiver.dispose()
})

test('HB-1051: dispose clears the dedupe window so a restarted receiver emits again', () => {
	const port = makePort()
	const bus = new TypedBus()
	const events = []
	bus.on('newsletter.channel-status', (payload) => events.push(payload))
	const receiver = new ChannelStatusReceiver(port, bus)
	receiver.start()
	port.emitStatus(statusStanza('ST-1'))
	receiver.dispose()
	receiver.start()
	port.emitStatus(statusStanza('ST-1'))
	assert.equal(events.length, 2)
	receiver.dispose()
})
