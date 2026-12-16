// fix326-b7-status-store-domain — batch 3.0.26 item 114
// (HB-974 addendum 63): the status store saved group
// authors and {text: undefined} contents. Authors now
// bind to the user domain and content needs a defined
// value. Trials fail without the fix; controls pin
// healthy entries.

import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { STATUS_BROADCAST_JID, makeStatusStore, extractStatusEntry } from '../dist/esm/services/status-store.js'

const hasCode = (code) => (err) => err instanceof KernelError && err.code === code
const AUTHOR = '628111@s.whatsapp.net'

test('item 114: a group author names no status post on either path', () => {
	const store = makeStatusStore()
	assert.throws(
		() => store.saveStatus({ id: 'm1', author: '12345@g.us', timestamp: 1, content: { text: 'hi' } }),
		hasCode('runtime/status-invalid-entry')
	)
	assert.equal(
		extractStatusEntry({ id: 'm1', chatId: STATUS_BROADCAST_JID, from: '12345@g.us', timestamp: 1, content: { text: 'hi' } }),
		undefined
	)
	assert.equal(store.size, 0)
})

test('item 114: a content whose only value is undefined is not a post', () => {
	const store = makeStatusStore()
	assert.throws(
		() => store.saveStatus({ id: 'm1', author: AUTHOR, timestamp: 1, content: { text: undefined } }),
		hasCode('service/invalid-request')
	)
	assert.equal(
		extractStatusEntry({ id: 'm1', chatId: STATUS_BROADCAST_JID, from: AUTHOR, timestamp: 1, content: { text: undefined } }),
		undefined
	)
	assert.equal(store.size, 0)
})

test('item 114: controls — a healthy user-authored text post stores and reads back', () => {
	const store = makeStatusStore()
	const saved = store.saveStatus({ id: 'm1', author: AUTHOR, timestamp: 1, content: { text: 'hi' } })
	assert.equal(saved.author, AUTHOR)
	assert.equal(store.getStatuses(AUTHOR)[0].content.text, 'hi')
})
