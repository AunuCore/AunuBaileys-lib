// fix2309 (HB-615 addendum 3): lawful SendQueue functions
// (port, now, sleep, canonicalizeChatId) carrying definitive
// failure fields were accepted and used to send. They now
// refuse send-queue-invalid-options at construction, like a
// non-function port. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { SendQueue } from '../dist/esm/services/send-queue.js'

const PEER = '628111@s.whatsapp.net'
const withFields = (value, fields) => Object.assign(value, fields)
const invalidOptions = (err) => err.code === 'runtime/send-queue-invalid-options'

test('fix2309 control: lawful queue functions construct and send', async () => {
	const queue = new SendQueue(async () => 'sent', {
		now: () => performance.now(),
		sleep: async () => {},
		canonicalizeChatId: (chatId) => chatId
	})
	try {
		assert.equal(await queue.send(PEER, { text: 'halo' }), 'sent')
	} finally {
		queue.dispose()
	}
})

test('fix2309: a port function with an error field refuses invalid-options', () => {
	assert.throws(() => new SendQueue(withFields(async () => 'sent', { error: 'port read failed' })), invalidOptions)
})

test('fix2309: a now function with acknowledged false refuses invalid-options', () => {
	assert.throws(
		() => new SendQueue(async () => 'sent', { now: withFields(() => performance.now(), { acknowledged: false }) }),
		invalidOptions
	)
})

test('fix2309: a sleep function with an errors field refuses invalid-options', () => {
	assert.throws(
		() => new SendQueue(async () => 'sent', { sleep: withFields(async () => {}, { errors: ['sleep read failed'] }) }),
		invalidOptions
	)
})

test('fix2309: a canonicalizeChatId function with an error field refuses invalid-options', () => {
	assert.throws(
		() => new SendQueue(async () => 'sent', { canonicalizeChatId: withFields((chatId) => chatId, { error: 'canonicalizer read failed' }) }),
		invalidOptions
	)
})
