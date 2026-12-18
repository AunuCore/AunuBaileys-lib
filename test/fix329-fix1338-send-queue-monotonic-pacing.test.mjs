// fix329-fix1338 — HB-1047 addendum 8: SendQueue
// pacing (per-minute window, per-chat gap, global
// gap) was measured on the wall clock by default —
// a wall correction forward erased the window and
// the gaps, bursting starts past maxPerMinute and
// perChatDelayMs. The default pacing clock is now
// monotonic; an injected now keeps its meaning.

import assert from 'node:assert/strict'
import test from 'node:test'

import { SendQueue } from '../dist/esm/services/send-queue.js'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

test('HB-1047 add. 8: a wall jump forward does not clear the per-minute window', async () => {
	const realNow = Date.now
	const starts = []
	const queue = new SendQueue(async (chatId) => { starts.push(chatId) }, { maxPerMinute: 2 })
	try {
		await queue.send('628222@s.whatsapp.net', { text: 'a' })
		await queue.send('628333@s.whatsapp.net', { text: 'b' })
		Date.now = () => realNow() + 120000
		const third = queue.send('628444@s.whatsapp.net', { text: 'c' }).catch((e) => e)
		await sleep(400)
		assert.equal(starts.length, 2, 'the third start still waits for the real minute window')
		queue.dispose()
		await third
	} finally {
		Date.now = realNow
		queue.dispose()
	}
})

test('HB-1047 add. 8: a wall jump forward does not erase the per-chat gap', async () => {
	const realNow = Date.now
	const starts = []
	const queue = new SendQueue(async (chatId) => { starts.push(chatId) }, { perChatDelayMs: 5000 })
	try {
		await queue.send('628222@s.whatsapp.net', { text: 'a' })
		Date.now = () => realNow() + 120000
		const second = queue.send('628222@s.whatsapp.net', { text: 'b' }).catch((e) => e)
		await sleep(400)
		assert.equal(starts.length, 1, 'the same-chat second start still waits out its gap')
		queue.dispose()
		await second
	} finally {
		Date.now = realNow
		queue.dispose()
	}
})
