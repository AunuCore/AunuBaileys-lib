// fix2036 (HB-676 addendum 233): ChannelStatusReceiver
// judged only a false/null ack-sendNode ack — a primitive
// or array ack kept the dedupe mark as if the ack had
// landed. Only a void or non-array object ack is lawful
// now; a refused ack releases the mark. Fully offline.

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

const makeReceiver = (sendImpl) => {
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

for (const ack of [0, '', 'ERR', true, Number.NaN, []]) {
	test(`fix2036: an ack sendNode ack of ${Array.isArray(ack) ? 'array' : `${typeof ack}:${String(ack)}`} releases the mark for redelivery`, async () => {
		const rig = makeReceiver((attempt) => (attempt === 1 ? ack : undefined))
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

test('fix2036 control: void and object ack sendNode acks keep the mark', async () => {
	for (const ack of [undefined, { id: 'M1' }]) {
		const rig = makeReceiver(() => ack)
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
