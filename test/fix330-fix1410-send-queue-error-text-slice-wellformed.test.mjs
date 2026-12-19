// fix1410 (HB-1018 addendum 121): the send queue's
// safeErrorMessage — the sole consumer is the
// send-queue-wait-failed cause — capped error text with a
// raw 512 slice, halving an astral character at the
// boundary into a U+FFFD artifact. The cap now uses the
// kernel well-formed renderer.

import assert from 'node:assert/strict'
import test from 'node:test'

import { SendQueue } from '../dist/esm/services/send-queue.js'

const ASTRAL = '\u{1F600}'
const CHAT = '628222@s.whatsapp.net'

test('fix1410: a pacing failure astral character straddling the 512 cap drops whole', async () => {
	const queue = new SendQueue(async () => ({ ok: true }), {
		perChatDelayMs: 1000,
		now: () => 1_000_000,
		sleep: async () => {
			throw new Error(`${'a'.repeat(511)}${ASTRAL}${'b'.repeat(32)}`)
		}
	})
	try {
		assert.deepEqual(await queue.send(CHAT, { text: 'one' }), { ok: true })
		await assert.rejects(queue.send(CHAT, { text: 'two' }), (err) => {
			assert.equal(err.code, 'runtime/send-queue-wait-failed')
			assert.equal(err.context?.cause, 'a'.repeat(511), 'the dangling high surrogate is dropped, not replaced')
			assert.ok(!err.message.includes('�'))
			return true
		})
	} finally {
		queue.dispose()
	}
})

test('fix1410 control: a pair fully inside the cap survives', async () => {
	const queue = new SendQueue(async () => ({ ok: true }), {
		perChatDelayMs: 1000,
		now: () => 1_000_000,
		sleep: async () => {
			throw new Error(`${'a'.repeat(510)}${ASTRAL}${'b'.repeat(32)}`)
		}
	})
	try {
		await queue.send(CHAT, { text: 'one' })
		await assert.rejects(queue.send(CHAT, { text: 'two' }), (err) => {
			assert.equal(err.context?.cause, `${'a'.repeat(510)}${ASTRAL}`)
			return true
		})
	} finally {
		queue.dispose()
	}
})
