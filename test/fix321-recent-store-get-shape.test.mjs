// fix321-recent-store-get-shape.test.mjs — batch 3.0.21 item 25
// (HB-1004 addendum 181): RecentMessageStore.get fed its arguments
// straight into the key template — get(Symbol(), 'x') escaped as
// a raw TypeError and get(123, 'x') coerced into the string key
// and handed back another identity's copy. A non-string identity
// now names no entry.

import assert from 'node:assert/strict'
import test from 'node:test'

import { RecentMessageStore } from '../dist/esm/services/view-once-download.js'

const stored = () => ({
	id: 'x',
	chatId: '123',
	from: '123',
	fromMe: false,
	timestamp: 1700000000,
	content: { text: 'halo' }
})

test('item 25: get refuses non-string identities without throwing or coercing', () => {
	const store = new RecentMessageStore()
	store.remember(stored())
	assert.equal(store.get(Symbol('chat'), 'x'), undefined)
	assert.equal(store.get(123, 'x'), undefined, 'a numeric chatId must not coerce into the string key')
	assert.equal(store.get('123', 42), undefined)
	assert.equal(store.get(null, 'x'), undefined)
	assert.equal(store.get('123', undefined), undefined)
	assert.equal(store.get({ toString: () => '123' }, 'x'), undefined)
})

test('item 25 control: the string identity still resolves', () => {
	const store = new RecentMessageStore()
	store.remember(stored())
	assert.equal(store.get('123', 'x').content.text, 'halo')
	assert.equal(store.get('123', 'absent'), undefined)
})
