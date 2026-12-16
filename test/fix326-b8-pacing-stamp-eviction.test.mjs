// fix326-b8-pacing-stamp-eviction.test.mjs — HB-858
// addendum 17 (batch 3.0.26 item 14): the per-chat pacing
// stamps sat in a one-tier 1000-entry BoundedMap — 1000
// other chats evicted one peer's stamp, and its next send
// skipped the per-chat gap entirely. Live stamps are now
// never evicted: they expire with their gap window, and at
// the cap a new chat waits for the oldest stamp to expire.
// Fails when the fix is neutralized (toggle-verified).

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { SendQueue } from '../dist/esm/services/send-queue.js'

test('HB-858 add.17: 1000 other chats cannot evict a live pacing stamp', async () => {
	let now = 1_700_000_000_000
	const starts = []
	const queue = new SendQueue(
		async (chatId) => {
			starts.push({ chatId, at: now })
			return 'ok'
		},
		{
			perChatDelayMs: 10_000,
			maxQueueSize: 5000,
			now: () => now,
			sleep: async (ms) => {
				now += ms
			}
		}
	)
	const peer = '628111@s.whatsapp.net'
	await queue.send(peer, { text: 'first' })
	// Flood the stamp map with 1000 other chats inside the
	// peer's gap window.
	const floods = []
	for (let index = 0; index < 1000; index += 1) {
		floods.push(queue.send(`628${100000 + index}@s.whatsapp.net`, { text: 'flood' }))
	}

	await Promise.all(floods)
	// The peer's second send must still honour the gap
	// measured from its first start: the fake clock only
	// advances through pacing sleeps, so a wait shows up
	// as a start at or after first + perChatDelayMs.
	await queue.send(peer, { text: 'second' })
	const peerStarts = starts.filter((entry) => entry.chatId === peer)
	assert.equal(peerStarts.length, 2)
	assert.ok(
		peerStarts[1].at - peerStarts[0].at >= 10_000,
		`peer gap was ${peerStarts[1].at - peerStarts[0].at}ms, expected at least 10000ms`
	)
	queue.dispose()
})

test('HB-858 add.17 control: an uncontended second send still waits out its gap', async () => {
	let now = 1_700_000_000_000
	const starts = []
	const queue = new SendQueue(
		async (chatId) => {
			starts.push({ chatId, at: now })
			return 'ok'
		},
		{
			perChatDelayMs: 10_000,
			now: () => now,
			sleep: async (ms) => {
				now += ms
			}
		}
	)
	await queue.send('628111@s.whatsapp.net', { text: 'first' })
	await queue.send('628111@s.whatsapp.net', { text: 'second' })
	assert.ok(starts[1].at - starts[0].at >= 10_000)
	queue.dispose()
})
