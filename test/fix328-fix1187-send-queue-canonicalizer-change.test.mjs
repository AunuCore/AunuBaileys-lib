// fix1187 (HB-858 addendum 21): SendQueue pacing stamps
// and zombie slots were keyed by the canonicalizer's
// answer at write time. The addendum 15 revalidation only
// catches a key flipping during an entry's own wait — a
// LID<->PN link learned BETWEEN sends left the earlier
// stamp/zombie under the old key, so the next send's
// lookup missed: the per-chat gap did not apply and two
// port calls for one peer overlapped. Stored records now
// carry their origin chatId and re-key under the
// canonicalizer's current answer at lookup.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { SendQueue } from '../dist/esm/services/send-queue.js'

const settle = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test('fix1187: a pacing stamp written before a link was learned still gaps the next send', async () => {
	let now = 1_000_000
	let linked = false
	const starts = []
	const queue = new SendQueue(
		async (chatId) => {
			starts.push(`${chatId}@${now}`)
		},
		{
			perChatDelayMs: 5000,
			now: () => now,
			sleep: async (ms) => {
				now += ms
			},
			canonicalizeChatId: (id) => (linked ? id.replace('@lid', '@s.whatsapp.net') : id)
		}
	)
	await queue.send('628222@lid', { text: 'satu' })
	linked = true
	await queue.send('628222@s.whatsapp.net', { text: 'dua' })
	queue.dispose()
	assert.deepEqual(starts, ['628222@lid@1000000', '628222@s.whatsapp.net@1005000'])
})

test('fix1187 control: linked from the start gaps identically', async () => {
	let now = 1_000_000
	const starts = []
	const queue = new SendQueue(
		async (chatId) => {
			starts.push(`${chatId}@${now}`)
		},
		{
			perChatDelayMs: 5000,
			now: () => now,
			sleep: async (ms) => {
				now += ms
			},
			canonicalizeChatId: (id) => id.replace('@lid', '@s.whatsapp.net')
		}
	)
	await queue.send('628222@lid', { text: 'satu' })
	await queue.send('628222@s.whatsapp.net', { text: 'dua' })
	queue.dispose()
	assert.deepEqual(starts, ['628222@lid@1000000', '628222@s.whatsapp.net@1005000'])
})

test('fix1187: a zombie written before a link was learned still holds the serial slot', async () => {
	let linked = false
	let release
	const gate = new Promise((resolve) => {
		release = resolve
	})
	let running = 0
	let maxConcurrent = 0
	let callIndex = 0
	const queue = new SendQueue(
		async () => {
			callIndex += 1
			const mine = callIndex
			running += 1
			maxConcurrent = Math.max(maxConcurrent, running)
			if (mine === 1) {
				await gate
			}

			running -= 1
		},
		{
			portTimeoutMs: 40,
			canonicalizeChatId: (id) => (linked ? id.replace('@lid', '@s.whatsapp.net') : id)
		}
	)
	await assert.rejects(() => queue.send('628222@lid', { text: 'satu' }), (error) => error?.code === 'runtime/send-queue-port-timeout')
	linked = true
	const second = queue.send('628222@s.whatsapp.net', { text: 'dua' })
	await settle(150)
	assert.equal(maxConcurrent, 1)
	release()
	await second
	await queue.idle()
	queue.dispose()
	assert.equal(maxConcurrent, 1)
})
