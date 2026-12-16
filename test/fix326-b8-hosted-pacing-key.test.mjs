// fix326-b8-hosted-pacing-key.test.mjs — HB-858 addendum
// 18 (batch 3.0.26 item 158): the SendQueue pacing key kept
// the server verbatim, so '123@hosted' and
// '123@s.whatsapp.net' held separate serial slots and
// separate per-chat gaps — after a timed-out first send
// (a live zombie), a hosted-spelling send ran concurrently
// with it. The pacing key now folds hosted→s.whatsapp.net
// and hosted.lid→lid, mirroring the identity map's server
// classes. Fails when the fix is neutralized
// (toggle-verified).

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { SendQueue } from '../dist/esm/services/send-queue.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test('HB-858 add.18: a hosted spelling cannot bypass the serial slot', async () => {
	let releaseFirst
	const firstGate = new Promise((resolve) => {
		releaseFirst = resolve
	})
	let portCalls = 0
	let active = 0
	let maxConcurrency = 0
	const queue = new SendQueue(
		async (chatId) => {
			portCalls += 1
			active += 1
			maxConcurrency = Math.max(maxConcurrency, active)
			if (chatId === '628111@s.whatsapp.net') {
				await firstGate
			}

			active -= 1
			return 'ok'
		},
		{ portTimeoutMs: 30 }
	)
	// First send times out at the port bound and becomes a
	// zombie holding the chat's serial slot.
	await assert.rejects(queue.send('628111@s.whatsapp.net', { text: 'first' }))
	const second = queue.send('628111@hosted', { text: 'second' })
	await sleep(80)
	// The hosted spelling names the same peer: its send
	// must still be waiting on the zombie's slot.
	assert.equal(portCalls, 1)
	assert.equal(maxConcurrency, 1)
	releaseFirst()
	await second
	assert.equal(portCalls, 2)
	assert.equal(maxConcurrency, 1)
	queue.dispose()
})

test('HB-858 add.18: hosted and plain spellings share one per-chat gap', async () => {
	let now = 1_700_000_000_000
	const starts = []
	const queue = new SendQueue(
		async (chatId) => {
			starts.push({ chatId, at: now })
			return 'ok'
		},
		{
			perChatDelayMs: 5000,
			now: () => now,
			sleep: async (ms) => {
				now += ms
			}
		}
	)
	await queue.send('628111@s.whatsapp.net', { text: 'first' })
	await queue.send('628111@hosted', { text: 'second' })
	assert.ok(starts[1].at - starts[0].at >= 5000, `hosted gap was ${starts[1].at - starts[0].at}ms`)
	queue.dispose()
})
