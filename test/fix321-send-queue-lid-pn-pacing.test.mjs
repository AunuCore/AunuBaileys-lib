// fix321-send-queue-lid-pn-pacing.test.mjs — 3.0.21 regression
// tests (batch 321, item 51): HB-858 addendum 11 — the per-chat
// pacing gap keyed on spelling alone, so alternating the LID
// and phone-number forms of one peer doubled the per-peer send
// rate. SendQueue now accepts a canonicalizeChatId option (the
// host binds its identity map) applied before the spelling
// normalisation; without the option the spelling-only pacing is
// the documented behaviour.
// Fully offline; scripted clock only.

import assert from 'node:assert/strict'
import test from 'node:test'

import { SendQueue } from '../dist/esm/services/send-queue.js'

const PN = '628123@s.whatsapp.net'
const LID = '100000000000002@lid'

const scriptedClock = () => {
	const clock = { now: 0 }
	clock.nowFn = () => clock.now
	clock.sleep = async (ms) => {
		clock.now += ms
	}
	return clock
}

const startsOf = async (options, chatIds) => {
	const clock = scriptedClock()
	const starts = []
	const queue = new SendQueue(
		async (chatId) => {
			starts.push({ chatId, at: clock.now })
			return 'ok'
		},
		{ perChatDelayMs: 5000, now: clock.nowFn, sleep: clock.sleep, ...options }
	)
	await Promise.all(chatIds.map((chatId) => queue.send(chatId, { text: 'x' })))
	await queue.idle()
	queue.dispose()
	return starts
}

test('HB-858 add. 11: with canonicalizeChatId bound, the LID and PN forms of one peer share the per-chat gap', async () => {
	const canonicalizeChatId = (chatId) => (chatId === LID ? PN : chatId)
	const starts = await startsOf({ canonicalizeChatId }, [PN, LID])
	assert.deepEqual(
		starts.map((entry) => entry.at),
		[0, 5000]
	)
})

test('HB-858 add. 11: the canonical form is spelling-normalised too (device form of the canonical peer waits)', async () => {
	const canonicalizeChatId = (chatId) => (chatId === LID ? '628123:7@s.whatsapp.net' : chatId)
	const starts = await startsOf({ canonicalizeChatId }, [PN, LID])
	assert.deepEqual(
		starts.map((entry) => entry.at),
		[0, 5000]
	)
})

test('HB-858 add. 11 control: without the option the two spellings pace separately (documented)', async () => {
	const starts = await startsOf({}, [PN, LID])
	assert.deepEqual(
		starts.map((entry) => entry.at),
		[0, 0]
	)
})

test('HB-858 add. 11: a throwing or garbage canonicalizer degrades to spelling pacing, never breaks the queue', async () => {
	const throwing = await startsOf(
		{
			canonicalizeChatId: () => {
				throw new Error('identity boom')
			}
		},
		[PN, PN]
	)
	assert.deepEqual(
		throwing.map((entry) => entry.at),
		[0, 5000]
	)
	const garbage = await startsOf({ canonicalizeChatId: () => 42 }, [PN, PN])
	assert.deepEqual(
		garbage.map((entry) => entry.at),
		[0, 5000]
	)
})

test('HB-858 add. 11: a non-function canonicalizeChatId is refused at construction', () => {
	assert.throws(
		() => new SendQueue(async () => 'ok', { canonicalizeChatId: 42 }),
		(error) => error.code === 'runtime/send-queue-invalid-options'
	)
})
