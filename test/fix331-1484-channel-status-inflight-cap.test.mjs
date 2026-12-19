// fix331-1484 — HB-1051 addendum 4: the channel-status
// in-flight markers and per-key waiters carried no cap —
// while a host emit hung, every distinct status added a
// marker and every redelivery parked another waiter.
// Past the caps the excess delivery returns unacked, so
// the server redelivers it once a slot frees.

import assert from 'node:assert/strict'
import test from 'node:test'

import { ChannelStatusReceiver } from '../dist/esm/services/newsletter-status.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'

const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })
const CHANNEL = '120363000000000001@newsletter'
const protoBytes = buildMessageProto({ text: 'Status kanal' })
const stanza = (id) => node('status', { from: CHANNEL, id, type: 'text', t: '1700000002' }, [node('plaintext', {}, protoBytes)])

const flush = async (rounds = 10) => {
	for (let i = 0; i < rounds; i += 1) await new Promise((resolve) => setImmediate(resolve))
}

const makeReceiver = () => {
	const handlers = new Map()
	const sent = []
	let emitCalls = 0
	const gates = []
	const port = {
		onNode: (tag, handler) => {
			handlers.set(tag, handler)
			return () => handlers.delete(tag)
		},
		sendNode: (n) => {
			sent.push(n)
		}
	}
	const bus = {
		emit: () => {
			emitCalls += 1
			return new Promise((resolve) => gates.push(resolve))
		}
	}
	const receiver = new ChannelStatusReceiver(port, bus)
	receiver.start()
	return {
		receiver,
		sent,
		gates,
		deliver: (id) => handlers.get('status')(stanza(id)),
		stats: () => ({ emitCalls, acks: sent.length })
	}
}

test('fix1484: redeliveries past the waiter cap return unacked instead of parking', async () => {
	const same = makeReceiver()
	for (let i = 0; i < 300; i += 1) same.deliver('ST-1')
	await flush()
	assert.equal(same.stats().emitCalls, 1, 'one emit for the status')
	assert.equal(same.stats().acks, 0, 'nothing acks while the emit hangs')
	for (const release of same.gates.splice(0)) release()
	await flush(20)
	// One emitter + 32 capped waiters ack; the excess
	// deliveries returned unacked for redelivery.
	assert.equal(same.stats().acks, 33, 'only the capped waiters ack after the emit settles')
	same.deliver('ST-1')
	await flush()
	assert.equal(same.stats().acks, 34, 'a redelivery after the settle acks against the dedupe mark')
	assert.equal(same.stats().emitCalls, 1, 'and does not re-emit')
	same.receiver.dispose()
})

test('fix1484: distinct statuses past the marker cap return unacked and emit on redelivery', async () => {
	const distinct = makeReceiver()
	for (let i = 0; i < 300; i += 1) distinct.deliver(`ST-${i}`)
	await flush()
	assert.equal(distinct.stats().emitCalls, 256, 'emits in flight cap at the marker bound')
	for (const release of distinct.gates.splice(0)) release()
	await flush(30)
	assert.equal(distinct.stats().acks, 256, 'the capped set acks; the excess stayed unacked')
	distinct.deliver('ST-299')
	await flush()
	assert.equal(distinct.stats().emitCalls, 257, 'the excess status emits on redelivery once a slot frees')
	for (const release of distinct.gates.splice(0)) release()
	await flush()
	assert.equal(distinct.stats().acks, 257)
	distinct.receiver.dispose()
})

test('fix1484 control: an instant emit dedupes and acks every delivery', async () => {
	const handlers = new Map()
	const sent = []
	let emitCalls = 0
	const port = {
		onNode: (tag, handler) => {
			handlers.set(tag, handler)
			return () => handlers.delete(tag)
		},
		sendNode: (n) => {
			sent.push(n)
		}
	}
	const receiver = new ChannelStatusReceiver(port, {
		emit: () => {
			emitCalls += 1
		}
	})
	receiver.start()
	for (let i = 0; i < 3; i += 1) handlers.get('status')(stanza('ST-1'))
	await flush()
	assert.equal(emitCalls, 1)
	assert.equal(sent.length, 3)
	receiver.dispose()
})
