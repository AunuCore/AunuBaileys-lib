// fix325-coord10-sendqueue-zombie-eviction.test.mjs —
// batch 3.0.25 COORD10 item 354 (HB-676 addendum 138).
//
// At MAX_ZOMBIES the queue evicted the oldest zombie,
// releasing its chat's serial slot while the timed-out port
// call still ran — the chat's next send started concurrently
// with it and per-chat order broke. The cap is now enforced
// at the pump: nothing new starts while the zombie map sits
// at the cap, and a slot is released only by its own call's
// settle.

import assert from 'node:assert/strict'
import test from 'node:test'

import { SendQueue } from '../dist/esm/services/send-queue.js'

const chat = (index) => `628${100000 + index}@s.whatsapp.net`

test('item 354 / HB-676 add. 138: reaching the zombie cap never releases a live serial slot', async () => {
	const releases = new Map()
	const concurrent = new Map()
	const maxConcurrent = new Map()
	const started = []
	const port = (chatId, content) => {
		started.push(content.text)
		const running = (concurrent.get(chatId) ?? 0) + 1
		concurrent.set(chatId, running)
		maxConcurrent.set(chatId, Math.max(maxConcurrent.get(chatId) ?? 0, running))
		return new Promise((resolve) => {
			releases.set(content.text, () => {
				concurrent.set(chatId, concurrent.get(chatId) - 1)
				resolve(content.text)
			})
		})
	}
	const queue = new SendQueue(port, { portTimeoutMs: 1, maxQueueSize: 5000 })
	try {
		// Fill the zombie map to its cap: 1000 chats whose port
		// calls hang past their timeout verdict.
		const timedOut = []
		for (let index = 0; index < 1000; index += 1) {
			timedOut.push(queue.send(chat(index), { text: `z${index}` }).then(
				() => 'resolved',
				(err) => err.code
			))
		}

		const verdicts = await Promise.all(timedOut)
		assert.ok(verdicts.every((code) => code === 'runtime/send-queue-port-timeout'), 'every hanging send timed out')
		assert.equal(queue.zombieCount, 1000, 'the zombie map sits at its cap')

		// A send for the OLDEST zombie's chat and one for a
		// fresh chat both queue behind the cap: neither may
		// start while 1000 port calls are still running.
		const oldestRetry = queue.send(chat(0), { text: 'z0-retry' }).then(
			() => 'resolved',
			(err) => err.code
		)
		const freshChat = queue.send(chat(5000), { text: 'fresh' }).then(
			() => 'resolved',
			(err) => err.code
		)
		await new Promise((resolve) => setTimeout(resolve, 50))
		assert.equal(started.includes('z0-retry'), false, 'the oldest zombie chat did not start over its live call')
		assert.equal(started.includes('fresh'), false, 'no new send starts at the zombie cap')
		assert.equal(maxConcurrent.get(chat(0)), 1, 'per-chat serial order held for the oldest zombie')

		// Settling the oldest zombie releases exactly its
		// slot: its chat's queued send runs next (FIFO), and
		// only after the zombie call finished.
		releases.get('z0')()
		assert.equal(await oldestRetry, 'runtime/send-queue-port-timeout', 'the retry ran and timed out on its own hang')
		assert.equal(maxConcurrent.get(chat(0)), 1, 'the retry never overlapped the zombie it waited for')

		// Settling one more zombie frees the fresh chat.
		releases.get('z1')()
		assert.equal(await freshChat, 'runtime/send-queue-port-timeout', 'the fresh chat ran once a slot freed')
	} finally {
		for (const release of releases.values()) {
			release()
		}

		queue.dispose()
	}
})

test('item 354 control: below the cap other chats proceed past a zombie', async () => {
	const releases = new Map()
	const port = (chatId, content) =>
		new Promise((resolve) => {
			releases.set(content.text, () => resolve(content.text))
		})
	const queue = new SendQueue(port, { portTimeoutMs: 5, maxQueueSize: 100 })
	try {
		const first = queue.send(chat(1), { text: 'a1' }).then(
			() => 'resolved',
			(err) => err.code
		)
		assert.equal(await first, 'runtime/send-queue-port-timeout')
		const other = queue.send(chat(2), { text: 'b1' })
		while (!releases.has('b1')) {
			await new Promise((resolve) => setTimeout(resolve, 1))
		}

		releases.get('b1')()
		assert.equal(await other, 'b1', 'an unblocked chat proceeds while a zombie hangs')
	} finally {
		for (const release of releases.values()) {
			release()
		}

		queue.dispose()
	}
})
