// fix324-groups-channel-status.test.mjs — batch 3.0.24
// items 95/96 (HB-1051 addendum 1, HB-676 addendum 118).
// Amended batch 3.0.25 (HB-1051 addendum 2): the receiver
// now awaits the emit before acking, so the ack lands a
// tick after emitStatus — the sent assertions below flush
// first. Behaviour is not loosened: the same ack, the
// same single emit, now ordered after the emit settles.
// a channel status carrying only server_id (or an id over
// the 256 cap) parsed and emitted but could never be
// acked, and async emit/ack results dropped unhandled
// while the dedupe mark suppressed the retry. Trials fail
// without the fix; controls pin the healthy ack path.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { buildChannelStatusAckNode, ChannelStatusReceiver, parseChannelStatusNode } from '../dist/esm/services/newsletter-status.js'

const CHANNEL = '120363000000000111@newsletter'
const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })

const statusStanza = (attrs) =>
	node('status', { from: CHANNEL, type: 'text', t: '1700000002', ...attrs }, [node('plaintext', {}, buildMessageProto({ text: 'Status kanal' }))])

const makePort = (sendImpl) => {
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
			return sendImpl ? sendImpl(stanza) : undefined
		}
	}
}

const flush = async () => {
	await new Promise((resolve) => setImmediate(resolve))
	await new Promise((resolve) => setImmediate(resolve))
}

test('item 95: a server_id-only status parses and acks by server_id', async () => {
	const stanza = statusStanza({ server_id: 'SRV-1' })
	const parsed = parseChannelStatusNode(stanza)
	assert.equal(parsed.id, 'SRV-1')
	const ack = buildChannelStatusAckNode(stanza)
	assert.equal(ack?.attrs.id, 'SRV-1')

	const port = makePort()
	const bus = new TypedBus()
	const events = []
	bus.on('newsletter.channel-status', (payload) => events.push(payload))
	const receiver = new ChannelStatusReceiver(port, bus)
	receiver.start()
	port.emitStatus(stanza)
	await flush()
	assert.equal(events.length, 1)
	assert.equal(port.sent.length, 1, 'the emitted status is ackable')
	assert.equal(port.sent[0].attrs.id, 'SRV-1')
	receiver.dispose()
})

test('item 95: an overlong id falls back to a clean server_id', () => {
	const stanza = statusStanza({ id: 'x'.repeat(300), server_id: 'SRV-2' })
	assert.equal(parseChannelStatusNode(stanza).id, 'SRV-2')
	assert.equal(buildChannelStatusAckNode(stanza)?.attrs.id, 'SRV-2')
	const unackable = statusStanza({ id: 'x'.repeat(300) })
	assert.throws(() => parseChannelStatusNode(unackable), (err) => err?.code === 'newsletter-status/invalid-status-node', 'an id neither side can echo is refused by both')
	assert.equal(buildChannelStatusAckNode(unackable), undefined)
})

test('item 96: an async ack rejection is settled and redelivery re-acks', async () => {
	const unhandled = []
	const onUnhandled = (reason) => unhandled.push(reason)
	process.on('unhandledRejection', onUnhandled)
	try {
		let failAck = true
		const port = makePort(() => (failAck ? Promise.reject(new Error('ack boom')) : undefined))
		const bus = new TypedBus()
		const events = []
		bus.on('newsletter.channel-status', (payload) => events.push(payload))
		const receiver = new ChannelStatusReceiver(port, bus)
		receiver.start()
		port.emitStatus(statusStanza({ id: 'ST-1' }))
		await flush()
		assert.deepEqual(unhandled, [])
		assert.equal(events.length, 1)
		failAck = false
		port.emitStatus(statusStanza({ id: 'ST-1' }))
		await flush()
		assert.equal(port.sent.length, 2, 'redelivery re-acks after the failed ack released the mark')
		receiver.dispose()
	} finally {
		process.off('unhandledRejection', onUnhandled)
	}
})

test('item 96: an async emit rejection releases the dedupe mark for redelivery', async () => {
	const unhandled = []
	const onUnhandled = (reason) => unhandled.push(reason)
	process.on('unhandledRejection', onUnhandled)
	try {
		const port = makePort()
		let failEmit = true
		const events = []
		const bus = {
			emit(event, payload) {
				if (failEmit) {
					return Promise.reject(new Error('emit boom'))
				}

				events.push(payload)
				return undefined
			}
		}
		const receiver = new ChannelStatusReceiver(port, bus)
		receiver.start()
		port.emitStatus(statusStanza({ id: 'ST-1' }))
		await flush()
		assert.deepEqual(unhandled, [])
		assert.equal(events.length, 0)
		failEmit = false
		port.emitStatus(statusStanza({ id: 'ST-1' }))
		await flush()
		assert.equal(events.length, 1, 'redelivery re-emits after the failed emit released the mark')
		receiver.dispose()
	} finally {
		process.off('unhandledRejection', onUnhandled)
	}
})

test('items 95/96 control: a healthy status emits once and acks once', async () => {
	const port = makePort()
	const bus = new TypedBus()
	const events = []
	bus.on('newsletter.channel-status', (payload) => events.push(payload))
	const receiver = new ChannelStatusReceiver(port, bus)
	receiver.start()
	port.emitStatus(statusStanza({ id: 'ST-1' }))
	await flush()
	assert.equal(events.length, 1)
	assert.deepEqual(port.sent, [{ tag: 'ack', attrs: { class: 'status', id: 'ST-1', to: CHANNEL, type: 'text' } }])
	receiver.dispose()
})
