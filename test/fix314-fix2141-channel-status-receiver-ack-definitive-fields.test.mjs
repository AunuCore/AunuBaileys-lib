// fix2141 (HB-676 addendum 260): ChannelStatusReceiver
// read a definitive record ack ({acknowledged:false} or a
// non-empty error) as delivered on both arms — a refused
// bus emit still marked and acked the status, and a refused
// ack-send kept the dedupe mark, so no redelivery ever
// re-emitted or re-acked. Both arms now refuse like
// false/null; void/plain/empty-error records stay lawful
// and a throwing field getter refuses on both arms. Fully
// offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { ChannelStatusReceiver } from '../dist/esm/services/newsletter-status.js'

const CHANNEL = '120363000000000001@newsletter'
const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })
const stanza = () =>
	node('status', { from: CHANNEL, id: 'ST-1', type: 'text', t: '1700000002' }, [node('plaintext', {}, buildMessageProto({ text: 'Status kanal' }))])
const flush = async () => {
	await new Promise((resolve) => setImmediate(resolve))
	await new Promise((resolve) => setImmediate(resolve))
}

const throwingAck = () => {
	const ack = {}
	Object.defineProperty(ack, 'acknowledged', {
		get() {
			throw new Error('field boom')
		}
	})
	return ack
}

const makeEmitReceiver = (emitImpl) => {
	const handlers = new Map()
	const sent = []
	const port = {
		onNode(tag, handler) {
			handlers.set(tag, handler)
			return () => handlers.delete(tag)
		},
		sendNode(stanzaNode) {
			sent.push(stanzaNode)
		},
		query: async () => ({ tag: 'iq', attrs: { type: 'result' }, content: [] })
	}
	let emitAttempts = 0
	const bus = {
		emit: async () => {
			emitAttempts += 1
			return emitImpl(emitAttempts)
		}
	}
	const receiver = new ChannelStatusReceiver(port, bus)
	receiver.start()
	return { receiver, sent, emit: () => handlers.get('status')?.(stanza()), attempts: () => emitAttempts }
}

const makeAckReceiver = (sendImpl) => {
	const handlers = new Map()
	let ackAttempts = 0
	const port = {
		onNode(tag, handler) {
			handlers.set(tag, handler)
			return () => handlers.delete(tag)
		},
		sendNode() {
			ackAttempts += 1
			return sendImpl(ackAttempts)
		},
		query: async () => ({ tag: 'iq', attrs: { type: 'result' }, content: [] })
	}
	const bus = new TypedBus()
	const events = []
	bus.on('newsletter.channel-status', (payload) => events.push(payload))
	const receiver = new ChannelStatusReceiver(port, bus)
	receiver.start()
	return { receiver, events, emit: () => handlers.get('status')?.(stanza()), ackAttempts: () => ackAttempts }
}

for (const [label, ack] of [
	['acknowledged-false', { acknowledged: false }],
	['error-string', { error: 'not delivered' }],
	['error-object', { error: { code: 'x' } }],
	['throwing-acknowledged-getter', throwingAck()]
]) {
	test(`fix2141: an emit ack of ${label} withholds mark and ack, redelivery re-emits`, async () => {
		const rig = makeEmitReceiver((attempt) => (attempt === 1 ? ack : undefined))
		try {
			rig.emit()
			await flush()
			assert.equal(rig.attempts(), 1)
			assert.equal(rig.sent.length, 0, 'no ack behind a refused emit')
			rig.emit()
			await flush()
			assert.equal(rig.attempts(), 2, 'the redelivery re-emits')
			assert.equal(rig.sent.length, 1, 'the landed emit acks')
		} finally {
			rig.receiver.dispose()
		}
	})

	test(`fix2141: an ack sendNode ack of ${label} releases the mark for redelivery`, async () => {
		const rig = makeAckReceiver((attempt) => (attempt === 1 ? ack : undefined))
		try {
			rig.emit()
			await flush()
			assert.equal(rig.events.length, 1)
			assert.equal(rig.ackAttempts(), 1)
			rig.emit()
			await flush()
			assert.equal(rig.events.length, 2, 'the redelivery re-emits behind the refused ack')
			assert.equal(rig.ackAttempts(), 2)
		} finally {
			rig.receiver.dispose()
		}
	})
}

test('fix2141 control: void, plain and empty-error emit acks mark and ack, redelivery does not re-emit', async () => {
	for (const ack of [undefined, {}, { acknowledged: true }, { error: null }, { error: '' }, { error: [] }]) {
		const rig = makeEmitReceiver(() => ack)
		try {
			rig.emit()
			await flush()
			rig.emit()
			await flush()
			assert.equal(rig.attempts(), 1)
			assert.equal(rig.sent.length, 2)
		} finally {
			rig.receiver.dispose()
		}
	}
})

test('fix2141 control: void, plain and empty-error ack sendNode acks keep the mark', async () => {
	for (const ack of [undefined, {}, { acknowledged: true }, { error: null }, { error: '' }, { error: [] }]) {
		const rig = makeAckReceiver(() => ack)
		try {
			rig.emit()
			await flush()
			rig.emit()
			await flush()
			assert.equal(rig.events.length, 1)
			assert.equal(rig.ackAttempts(), 2)
		} finally {
			rig.receiver.dispose()
		}
	}
})
