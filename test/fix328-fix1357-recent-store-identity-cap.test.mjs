// fix328-fix1357 — batch 3.0.28 feature-fix (HB-982
// addendum 172, run-3010 hunt): RecentMessageStore
// retained id/chatId of any length — a 1.000.000-char
// wire id became a Map key and a stored copy, so the
// entry bound held count, never bytes. Identities now
// take the sibling caps (id ≤1024, chatId ≤256).

import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { RecentMessageStore } from '../dist/esm/services/view-once-download.js'

const invalidMessage = (err) => err instanceof KernelError && err.code === 'runtime/recent-store-invalid-message'

const message = (id, chatId) => ({ id, chatId, content: { text: 'hi' } })

test('fix1357: over-cap identities refuse at remember', () => {
	const store = new RecentMessageStore()
	assert.throws(() => store.remember(message('x'.repeat(1025), '628123456789@s.whatsapp.net')), invalidMessage)
	assert.throws(() => store.remember(message('ABC', 'y'.repeat(257))), invalidMessage)
	assert.throws(() => store.remember(message('x'.repeat(1000000), '628123456789@s.whatsapp.net')), invalidMessage)
})

test('fix1357: at-cap identities remember and get; over-cap get answers undefined', () => {
	const store = new RecentMessageStore()
	const id = 'x'.repeat(1024)
	const chatId = 'y'.repeat(256)
	store.remember(message(id, chatId))
	assert.equal(store.get(chatId, id)?.id, id)
	assert.equal(store.get('y'.repeat(257), id), undefined)
	assert.equal(store.get(chatId, 'x'.repeat(1025)), undefined)
})
