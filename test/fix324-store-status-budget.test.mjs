// fix324-store-status-budget.test.mjs — Batch 3.0.24
// regression tests (group F, store/auth/migration):
// - HB-982 add. 118: getStatuses copied the whole store
//   with no aggregate byte budget — 40 entries of 512 KiB
//   copied 20 MiB per call, and at the entry ceiling one
//   listing materialised ~1 GiB of fresh copies. The
//   listing now carries fetchStatuses' 16 MiB aggregate
//   budget, newest first.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { MAX_STATUS_FETCH_RESULT_BYTES, makeStatusStore } from '../dist/esm/services/status-store.js'

const entry = (index, textLength = 512 * 1024) => ({
	id: `status-${index}`,
	author: '628111@s.whatsapp.net',
	timestamp: 1_700_000_000 + index,
	content: { text: 'x'.repeat(textLength) }
})

const contentBytes = (listed) => listed.reduce((sum, item) => sum + item.content.text.length, 0)

test('HB-982 add.118: getStatuses stops at the aggregate byte budget, newest first', () => {
	const store = makeStatusStore()
	for (let index = 0; index < 40; index += 1) {
		store.saveStatus(entry(index))
	}

	const listed = store.getStatuses()
	assert.ok(listed.length < 40, `the budget must trim the listing, got all ${listed.length} entries`)
	assert.ok(contentBytes(listed) <= MAX_STATUS_FETCH_RESULT_BYTES, `listed content must fit the budget, got ${contentBytes(listed)}`)
	assert.equal(listed[0].id, 'status-39', 'the newest entry is always included')
	assert.equal(listed[listed.length - 1].id, `status-${40 - listed.length}`, 'older entries past the budget are left out')
})

test('HB-982 add.118: a small store still lists everything, and the author filter still applies', () => {
	const store = makeStatusStore()
	store.saveStatus({ id: 'a', author: '628111@s.whatsapp.net', timestamp: 1, content: { text: 'one' } })
	store.saveStatus({ id: 'b', author: '628222@s.whatsapp.net', timestamp: 2, content: { text: 'two' } })
	assert.equal(store.getStatuses().length, 2)
	const filtered = store.getStatuses('628222@s.whatsapp.net')
	assert.equal(filtered.length, 1)
	assert.equal(filtered[0].id, 'b')
})

test('HB-982 add.118: listed entries are still copies, not the stored entries', () => {
	const store = makeStatusStore()
	store.saveStatus(entry(1, 10))
	const listed = store.getStatuses()
	listed[0].content.text = 'mutated'
	assert.equal(store.getStatuses()[0].content.text.length, 10)
})
