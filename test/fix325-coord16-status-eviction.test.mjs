// Fix 3.0.25 COORD16 regression tests — HB-725
// addendum 8 (item 421): StatusStore eviction picked its
// victim by save order, not entry age, so a late backfill
// of an old status evicted the newest live one. The
// victim is now the smallest timestamp (ties by save
// order), and fetchStatuses prunes its retained result
// by per-entry membership instead of assuming evicted
// entries form a save-order prefix. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { makeStatusStore } from '../dist/esm/services/status-store.js'

const AUTHOR = '628111@s.whatsapp.net'
const BASE = 1_700_000_000_000

const entry = (id, timestamp) => ({ id, author: AUTHOR, timestamp, content: { text: `post ${id}` } })

const message = (id, timestamp) => ({
	chatId: 'status@broadcast',
	id,
	from: AUTHOR,
	timestamp,
	content: { text: `post ${id}` }
})

const survivorIds = (store) => store.getStatuses().map((saved) => saved.id).sort()

test('HB-725 add. 8: a late backfill evicts itself, not the newest live status', () => {
	const store = makeStatusStore({ maxEntries: 3 })
	store.saveStatus(entry('A', BASE + 3000))
	store.saveStatus(entry('B', BASE + 2000))
	store.saveStatus(entry('C', BASE + 1000))
	store.saveStatus(entry('D', BASE + 500))
	assert.deepEqual(survivorIds(store), ['A', 'B', 'C'], 'the backfilled oldest status is the victim')
	assert.equal(store.size, 3)
})

test('HB-725 add. 8: re-saving does not move the victim off the oldest timestamp', () => {
	const store = makeStatusStore({ maxEntries: 3 })
	store.saveStatus(entry('A', BASE + 3000))
	store.saveStatus(entry('B', BASE + 2000))
	store.saveStatus(entry('C', BASE + 1000))
	store.saveStatus(entry('A', BASE + 3000))
	store.saveStatus(entry('D', BASE + 2500))
	assert.deepEqual(survivorIds(store), ['A', 'B', 'D'], 'C carries the smallest timestamp and is evicted')
})

test('HB-725 add. 8: timestamp ties break by save order', () => {
	const store = makeStatusStore({ maxEntries: 2 })
	store.saveStatus(entry('X', BASE + 1000))
	store.saveStatus(entry('Y', BASE + 2000))
	store.saveStatus(entry('X', BASE + 1000))
	store.saveStatus(entry('Z', BASE + 1500))
	assert.deepEqual(survivorIds(store), ['Y', 'Z'], 'X is the smallest timestamp even after its re-save')
})

test('HB-725 add. 8: fetchStatuses drops an evicted backfill from its result', () => {
	const store = makeStatusStore({ maxEntries: 3 })
	const fetched = store.fetchStatuses([
		message('A', BASE + 3000),
		message('B', BASE + 2000),
		message('C', BASE + 1000),
		message('D', BASE + 500)
	])
	assert.deepEqual(fetched.map((saved) => saved.id).sort(), ['A', 'B', 'C'])
})

test('HB-725 add. 8: fetchStatuses drops a mid-order eviction victim from its result', () => {
	const store = makeStatusStore({ maxEntries: 3 })
	const fetched = store.fetchStatuses([
		message('A', BASE + 3000),
		message('B', BASE + 1000),
		message('C', BASE + 2000),
		message('D', BASE + 2500)
	])
	assert.deepEqual(fetched.map((saved) => saved.id).sort(), ['A', 'C', 'D'], 'B is evicted from the middle of save order')
})

test('HB-725 add. 8 control: rising timestamps still evict the oldest entry', () => {
	const store = makeStatusStore({ maxEntries: 3 })
	store.saveStatus(entry('A', BASE + 1000))
	store.saveStatus(entry('B', BASE + 2000))
	store.saveStatus(entry('C', BASE + 3000))
	store.saveStatus(entry('D', BASE + 4000))
	assert.deepEqual(survivorIds(store), ['B', 'C', 'D'])
})
