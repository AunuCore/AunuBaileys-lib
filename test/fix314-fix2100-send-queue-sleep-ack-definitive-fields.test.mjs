// fix2100 (HB-676 addendum 242): the pacing sleep judged
// only primitive/array acks, so a record answering
// acknowledged:false or a non-empty error read as slept
// and the queue continued without pacing. It now fails
// the entry send-queue-wait-failed. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { createSendQueue } from '../dist/esm/services/send-queue.js'

const PEER = '628222@s.whatsapp.net'

const makeQueue = (sleepAck) => {
	let now = 1_000_000
	let sends = 0
	let sleeps = 0
	const queue = createSendQueue(
		async () => { sends += 1 },
		{
			perChatDelayMs: 100,
			now: () => now,
			sleep: async (ms) => {
				sleeps += 1
				now += ms
				return sleepAck
			}
		}
	)
	return { queue, counts: () => ({ sends, sleeps }) }
}

const throwingAck = {}
Object.defineProperty(throwingAck, 'acknowledged', {
	get() {
		throw new Error('boom')
	}
})

for (const [label, ack] of [
	['acknowledged-false', { acknowledged: false }],
	['error-string', { error: 'did not wait' }],
	['throwing-acknowledged-getter', throwingAck]
]) {
	test(`fix2100: a pacing sleep ack of ${label} fails the entry`, async () => {
		const { queue, counts } = makeQueue(ack)
		await queue.send(PEER, { text: 'satu' })
		await assert.rejects(
			queue.send(PEER, { text: 'dua' }),
			(err) => err.code === 'runtime/send-queue-wait-failed'
		)
		assert.equal(counts().sends, 1, 'the second send never left')
		assert.equal(counts().sleeps, 1, 'one refused sleep, no spin')
		await queue.dispose()
	})
}

test('fix2100 control: void, plain-object, acknowledged-true and empty-error sleep acks pace normally', async () => {
	for (const ack of [undefined, {}, { acknowledged: true }, { error: '' }]) {
		const { queue, counts } = makeQueue(ack)
		await queue.send(PEER, { text: 'satu' })
		await queue.send(PEER, { text: 'dua' })
		assert.equal(counts().sends, 2)
		assert.equal(counts().sleeps, 1)
		await queue.dispose()
	}
})
