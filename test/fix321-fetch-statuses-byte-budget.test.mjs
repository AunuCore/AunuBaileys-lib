// fix321-fetch-statuses-byte-budget.test.mjs — batch 3.0.21 item 77
// HB-982 addendum 102: fetchStatuses retained every saved entry as a
// copy with no byte budget — a 200 x 50 KB batch against a 10-entry
// store retained 10 MB of result copies for a 500 KB store. The
// result now holds only entries still stored, within a written
// byte budget (oldest retained copies drop first).

import assert from 'node:assert/strict'
import test from 'node:test'

import { makeStatusStore } from '../dist/esm/services/status-store.js'

const MAX_STATUS_FETCH_RESULT_BYTES = 16 * 1024 * 1024

const stored = (id, text, timestamp = 1000) => ({
	id,
	chatId: 'status@broadcast',
	from: '628111@s.whatsapp.net',
	timestamp,
	content: { text }
})

const retainedBytesOf = (entries) =>
	entries.reduce((total, entry) => total + (typeof entry.content?.text === 'string' ? entry.content.text.length : 0), 0)

test('HB-982 add. 102: the result holds only entries still stored past the entry cap', () => {
	const store = makeStatusStore({ maxEntries: 10 })
	const batch = Array.from({ length: 200 }, (_, i) => stored(String(i), 'x'.repeat(50_000), i))
	const saved = store.fetchStatuses(batch)
	assert.equal(store.size, 10)
	assert.ok(saved.length <= 10, `result retained ${saved.length} entries for a 10-entry store`)
	assert.ok(retainedBytesOf(saved) <= 10 * 50_000)
	// The retained window is the newest entries, matching the store.
	assert.equal(saved.at(-1).id, '199')
	assert.deepEqual(
		saved.map((entry) => entry.id),
		store.getStatuses().map((entry) => entry.id).sort((a, b) => Number(a) - Number(b))
	)
})

test('HB-982 add. 102: the result stays within the byte budget under a large store', () => {
	const store = makeStatusStore({ maxEntries: 1000 })
	const batch = Array.from({ length: 100 }, (_, i) => stored(String(i), 'y'.repeat(300_000), i))
	const saved = store.fetchStatuses(batch)
	assert.equal(store.size, 100)
	assert.ok(
		retainedBytesOf(saved) <= MAX_STATUS_FETCH_RESULT_BYTES,
		`result retained ${retainedBytesOf(saved)} bytes past the ${MAX_STATUS_FETCH_RESULT_BYTES} budget`
	)
	assert.ok(saved.length < 100, 'the byte budget dropped the oldest retained copies')
	assert.equal(saved.at(-1).id, '99')
})

test('HB-982 add. 102: a small batch still returns every saved entry (control)', () => {
	const store = makeStatusStore()
	const saved = store.fetchStatuses([stored('1', 'a'), stored('2', 'b'), stored('3', 'c')])
	assert.equal(saved.length, 3)
	assert.equal(store.size, 3)
})

test('HB-982 add. 102: a re-saved entry appears once with its newest content', () => {
	const store = makeStatusStore()
	const saved = store.fetchStatuses([stored('1', 'first'), stored('2', 'other'), stored('1', 'second')])
	assert.equal(saved.length, 2)
	assert.equal(saved.find((entry) => entry.id === '1').content.text, 'second')
})
