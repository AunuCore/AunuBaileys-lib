// fix321-status-author-canonical.test.mjs — batch 3.0.21 item 73
// HB-849 addendum 15: the status store kept the author verbatim, so
// a device-spelled author ('628111:5@...') missed the canonical
// lookup and the same post saved under two spellings duplicated.
// Authors now canonicalise on both save paths and on the
// getStatuses argument.

import assert from 'node:assert/strict'
import test from 'node:test'

import { extractStatusEntry, makeStatusStore } from '../dist/esm/services/status-store.js'

const stored = (id, from, timestamp = 1000) => ({
	id,
	chatId: 'status@broadcast',
	from,
	timestamp,
	content: { text: `post ${id}` }
})

test('HB-849 add. 15: a device-spelled author is found by the canonical lookup', () => {
	const store = makeStatusStore()
	store.saveStatus(stored('1', '628111:5@s.whatsapp.net'))
	assert.equal(store.getStatuses('628111@s.whatsapp.net').length, 1)
	assert.equal(store.getStatuses('628111@s.whatsapp.net')[0].author, '628111@s.whatsapp.net')
})

test('HB-849 add. 15: the same post under two spellings stays one entry', () => {
	const store = makeStatusStore()
	store.saveStatus(stored('1', '628111:5@s.whatsapp.net'))
	store.saveStatus(stored('1', '628111@s.whatsapp.net'))
	assert.equal(store.size, 1)
})

test('HB-849 add. 15: the direct-entry path canonicalises leading zeros and a bare author', () => {
	const store = makeStatusStore()
	const saved = store.saveStatus({ id: '2', author: '00628222@s.whatsapp.net', timestamp: 5, content: { text: 'x' } })
	assert.equal(saved.author, '628222@s.whatsapp.net')
	store.saveStatus({ id: '3', author: '628333', timestamp: 6, content: { text: 'y' } })
	assert.equal(store.getStatuses('628333@s.whatsapp.net').length, 1)
	assert.equal(store.getStatuses('628333:9@s.whatsapp.net').length, 1)
})

test('HB-849 add. 15: extractStatusEntry canonicalises the author', () => {
	const entry = extractStatusEntry(stored('9', '00628444:2@lid'))
	assert.equal(entry.author, '628444@lid')
})

test('HB-849 add. 15: a non-digit author keeps its spelling and still dedupes (control)', () => {
	// Batch 3.0.26 amendment (item 114, HB-974 add. 63):
	// a status author is a user address — the non-digit
	// author this control used to store verbatim now
	// names no author at all. The stored-message path
	// extracts nothing; the direct-entry path refuses
	// structured. Digit-author dedupe stands beside it.
	const store = makeStatusStore()
	assert.equal(store.saveStatus(stored('1', 'a@s.whatsapp.net')), undefined)
	assert.equal(store.size, 0)
	assert.equal(store.getStatuses('a@s.whatsapp.net').length, 0)
	assert.equal(extractStatusEntry(stored('1', 'a@s.whatsapp.net')), undefined)
	assert.throws(
		() => store.saveStatus({ id: '1', author: 'a@s.whatsapp.net', timestamp: 5, content: { text: 'x' } }),
		(err) => err && err.code === 'runtime/status-invalid-entry'
	)

	// The digit-author dedupe the control guarded: the
	// same post under two spellings stays one entry.
	store.saveStatus(stored('1', '628111:5@s.whatsapp.net'))
	store.saveStatus(stored('1', '628111@s.whatsapp.net'))
	assert.equal(store.size, 1)
	assert.equal(store.getStatuses('628111@s.whatsapp.net').length, 1)
})
