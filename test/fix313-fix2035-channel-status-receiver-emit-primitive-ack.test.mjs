// fix2035 (HB-676 addendum 232): ChannelStatusReceiver
// judged only a false/null bus emit ack — a primitive or
// array ack still marked and acked the status and the
// redelivery never re-emitted. Only a void or non-array
// object ack is lawful now. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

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

const makeReceiver = (emitImpl) => {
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

for (const ack of [0, '', 'ERR', true, Number.NaN, []]) {
	test(`fix2035: an emit ack of ${Array.isArray(ack) ? 'array' : `${typeof ack}:${String(ack)}`} withholds mark and ack, redelivery re-emits`, async () => {
		const rig = makeReceiver((attempt) => (attempt === 1 ? ack : undefined))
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
}

test('fix2035 control: void and object emit acks mark and ack, redelivery does not re-emit', async () => {
	for (const ack of [undefined, { id: 'M1' }]) {
		const rig = makeReceiver(() => ack)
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
