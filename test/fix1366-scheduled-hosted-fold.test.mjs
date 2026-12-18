// fix1366-scheduled-hosted-fold.test.mjs — HB-795 addendum 76
// (batch 3.0.29 item 99): canonicalScheduledChatId folded
// leading zeros and device suffixes but not the hosted
// spellings, so one chat held two per-chat caps — a hosted
// spelling scheduled past a full plain cap, and a plain
// cancel missed hosted entries. The hosted forms now fold
// onto their plain class twins before cap/cancel. Fully
// offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { ScheduledMessageRegistry, buildUnscheduleProtocolMessage, generateRevealKey } from '../dist/esm/services/scheduled.js'

const NOW = 1700000000

const addOne = (reg, key, chatId, id) =>
	reg.add({ chatId, content: { text: 'x' }, sendAtSeconds: NOW + 3600, nowSeconds: NOW, id }, key)

test('fix1366: the hosted spelling shares the plain per-chat cap', () => {
	const reg = new ScheduledMessageRegistry()
	const key = generateRevealKey()
	for (let i = 0; i < 30; i++) {
		addOne(reg, key, '123@s.whatsapp.net', `a${i}`)
	}

	assert.throws(
		() => addOne(reg, key, '123@hosted', 'h0'),
		(err) => err instanceof KernelError && err.code === 'scheduled/chat-cap-exceeded',
		'a hosted add past the plain cap is refused'
	)
	assert.equal(reg.count('123@hosted'), 30, 'the hosted spelling counts the plain entries')
	assert.equal(reg.count('123@s.whatsapp.net'), 30)
})

test('fix1366: a plain cancel removes a hosted entry and hosted entries carry the plain canonical id', () => {
	const reg = new ScheduledMessageRegistry()
	const key = generateRevealKey()
	const entry = addOne(reg, key, '456@hosted', 'h1')
	assert.equal(entry.chatId, '456@s.whatsapp.net', 'the entry carries the folded canonical chat id')
	assert.equal(entry.envelope.chatId, '456@s.whatsapp.net', 'the envelope carries the folded canonical chat id')
	assert.equal(reg.count('456@s.whatsapp.net'), 1, 'the plain spelling sees the hosted entry')
	assert.equal(
		reg.cancel(buildUnscheduleProtocolMessage({ chatId: '456@s.whatsapp.net', scheduledId: 'h1' })),
		true,
		'a plain cancel removes the hosted entry'
	)
	assert.equal(reg.count('456@hosted'), 0)
})

test('fix1366: the hosted.lid spelling folds onto lid', () => {
	const reg = new ScheduledMessageRegistry()
	const key = generateRevealKey()
	const entry = addOne(reg, key, '789@hosted.lid', 'l1')
	assert.equal(entry.chatId, '789@lid')
	assert.equal(reg.count('789@lid'), 1)
	assert.equal(reg.cancel(buildUnscheduleProtocolMessage({ chatId: '789@lid', scheduledId: 'l1' })), true)
})
