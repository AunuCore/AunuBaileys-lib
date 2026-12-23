// fix2026 (HB-676 addendum 227): the pacing sleep ack was
// never judged, so a refused sleep spun the pacing loop
// instead of failing the entry. A non-void primitive/array
// (or false/null) ack now refuses send-queue-wait-failed;
// void/object acks stay lawful. Fully offline.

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

for (const ack of [false, null, 0, '', 'ERR', true, Number.NaN, []]) {
	test(`fix2026: a pacing sleep ack of ${String(ack)} fails the entry`, async () => {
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

test('fix2026 control: void and object sleep acks pace normally', async () => {
	for (const ack of [undefined, { id: 'x' }]) {
		const { queue, counts } = makeQueue(ack)
		await queue.send(PEER, { text: 'satu' })
		await queue.send(PEER, { text: 'dua' })
		assert.equal(counts().sends, 2)
		assert.equal(counts().sleeps, 1)
		await queue.dispose()
	}
})
