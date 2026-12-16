// Fix 3.0.25 COORD3 regression test — run-2898 susulan
// item 285 (HB-676 add. 136): the SendQueue pacing sleep
// is duration-bounded. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { createSendQueue } from '../dist/esm/services/send-queue.js'

const A = '628111@s.whatsapp.net'
const within = async (promise, ms) =>
	Promise.race([
		promise.then(
			(value) => ({ settled: true, value }),
			(error) => ({ settled: true, error })
		),
		new Promise((resolve) => setTimeout(() => resolve({ settled: false }), ms))
	])

test('HB-676 add. 136 (item 285): a pacing sleep that never settles fails the entry structurally', async () => {
	const sent = []
	const queue = createSendQueue(
		async (chatId) => {
			sent.push(chatId)
			return chatId
		},
		{ minDelayMs: 50, sleep: () => new Promise(() => {}) }
	)
	try {
		const first = await within(queue.send(A, { text: 'satu' }), 1000)
		assert.equal(first.settled, true)
		assert.equal(first.value, A)
		const second = queue.send(A, { text: 'dua' })
		const outcome = await within(second, 3000)
		assert.equal(outcome.settled, true, 'the paced entry settles without dispose()')
		assert.equal(outcome.error?.code, 'runtime/send-queue-wait-failed')
		const idle = await within(queue.idle(), 1000)
		assert.equal(idle.settled, true, 'idle() resolves after the bounded failure')
		assert.equal(sent.length, 1, 'only the first entry reached the port')
	} finally {
		queue.dispose()
	}
})

test('HB-676 add. 136 (item 285) control: a settling pacing sleep still paces normally', async () => {
	const sent = []
	const queue = createSendQueue(
		async (chatId) => {
			sent.push(chatId)
			return chatId
		},
		{ minDelayMs: 20, sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)) }
	)
	try {
		assert.equal(await queue.send(A, { text: 'satu' }), A)
		assert.equal(await queue.send(A, { text: 'dua' }), A)
		await queue.idle()
		assert.equal(sent.length, 2)
	} finally {
		queue.dispose()
	}
})
