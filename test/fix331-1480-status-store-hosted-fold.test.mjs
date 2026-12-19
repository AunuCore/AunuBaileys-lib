// fix331-1480 — HB-795 addendum 103: canonicalStatusAuthor
// kept the hosted server verbatim, splitting one
// author's entries: a post saved hosted was invisible
// to the plain lookup, the same post in both spellings
// stored twice, and at maxEntries=1 the hosted re-save
// evicted the plain entry of the same live post.

import assert from 'node:assert/strict'
import test from 'node:test'

import { makeStatusStore } from '../dist/esm/services/status-store.js'

const entry = (id, author) => ({ id, author, timestamp: 1700000000, content: { text: 'halo' } })

test('fix1480: a hosted save is found by the plain lookup and stays one entry', () => {
	const store = makeStatusStore({ maxEntries: 10 })
	store.saveStatus(entry('S1', '628111@hosted'))
	assert.equal(store.getStatuses('628111@s.whatsapp.net').length, 1, 'the plain lookup finds the hosted save')
	assert.equal(store.getStatuses('628111@hosted').length, 1, 'the hosted lookup finds it too')
	store.saveStatus(entry('S1', '628111@s.whatsapp.net'))
	assert.equal(store.size, 1, 'the same post in both spellings is one entry')
	assert.equal(store.getStatuses()[0].author, '628111@s.whatsapp.net', 'the stored author is folded')
})

test('fix1480: a hosted re-save at maxEntries=1 does not evict the same live post', () => {
	const store = makeStatusStore({ maxEntries: 1 })
	store.saveStatus(entry('S1', '628111@s.whatsapp.net'))
	store.saveStatus(entry('S1', '628111@hosted'))
	assert.equal(store.size, 1)
	assert.equal(store.getStatuses('628111@s.whatsapp.net').length, 1, 'the live post stays readable in plain form')
})

test('fix1480: a hosted.lid save folds to the lid form', () => {
	const store = makeStatusStore({ maxEntries: 10 })
	store.saveStatus(entry('S1', '888@hosted.lid'))
	assert.equal(store.getStatuses('888@lid').length, 1)
	store.saveStatus(entry('S1', '888@lid'))
	assert.equal(store.size, 1)
})

test('fix1480: one fetch batch with both spellings returns the post once', () => {
	const store = makeStatusStore({ maxEntries: 10 })
	const msg = (from) => ({ chatId: 'status@broadcast', id: 'S9', from, timestamp: 1700000000, content: { text: 'halo' } })
	const fetched = store.fetchStatuses([msg('628111@hosted'), msg('628111@s.whatsapp.net')])
	assert.equal(fetched.length, 1, 'the twin spellings dedupe in one batch')
	assert.equal(store.size, 1)
})

test('fix1480 control: device spellings already folded', () => {
	const store = makeStatusStore({ maxEntries: 10 })
	store.saveStatus(entry('S1', '628111:5@s.whatsapp.net'))
	store.saveStatus(entry('S1', '628111@s.whatsapp.net'))
	assert.equal(store.size, 1)
	assert.equal(store.getStatuses('628111@s.whatsapp.net').length, 1)
})
