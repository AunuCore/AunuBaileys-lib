// fix1403 (HB-982 addendum 181): RecentMessageStore bounded
// only its entry count — per-entry copies are capped, but
// the aggregate was not (50 entries of 1M chars retained
// 50M). The store now carries an aggregate byte budget
// (maxBytes, default 32 MiB): least-recently-used entries
// evict until both bounds hold, the newest always retained.

import assert from 'node:assert/strict'
import test from 'node:test'

import { RecentMessageStore } from '../dist/esm/services/view-once-download.js'

const CHAT = '628222@s.whatsapp.net'
const message = (id, chars) => ({
	id,
	chatId: CHAT,
	from: CHAT,
	fromMe: false,
	timestamp: 1_700_000_000_000,
	content: { text: 'x'.repeat(chars) }
})

test('fix1403: the byte budget evicts least-recently-used entries past the aggregate bound', () => {
	const store = new RecentMessageStore({ capacity: 100, maxBytes: 3_000 })
	for (let i = 1; i <= 5; i += 1) {
		store.remember(message(`M${i}`, 1_000))
	}
	assert.ok(store.size <= 3, `retained entries bounded by bytes, not count (size=${store.size})`)
	assert.equal(store.get(CHAT, 'M1'), undefined, 'the oldest entry was evicted')
	assert.ok(store.get(CHAT, 'M5') !== undefined, 'the newest entry is always retained')
	store.dispose()
})

test('fix1403: refreshing an entry moves its charge with it', () => {
	const store = new RecentMessageStore({ capacity: 100, maxBytes: 3_000 })
	store.remember(message('M1', 1_000))
	store.remember(message('M2', 1_000))
	store.remember(message('M1', 1_000))
	store.remember(message('M3', 1_000))
	assert.ok(store.get(CHAT, 'M1') !== undefined, 'the refreshed entry survives')
	assert.equal(store.get(CHAT, 'M2'), undefined, 'the stale entry evicts first')
	store.dispose()
})

test('fix1403 control: the default budget retains by capacity; an invalid budget refuses', () => {
	const store = new RecentMessageStore({ capacity: 3 })
	for (let i = 1; i <= 5; i += 1) {
		store.remember(message(`M${i}`, 100))
	}
	assert.equal(store.size, 3, 'the count cap still bounds under the default byte budget')
	store.dispose()

	assert.throws(() => new RecentMessageStore({ maxBytes: 0 }), (err) => err.code === 'runtime/recent-store-invalid-options')
	assert.throws(() => new RecentMessageStore({ maxBytes: 300 * 1024 * 1024 }), (err) => err.code === 'runtime/recent-store-invalid-options')
})
