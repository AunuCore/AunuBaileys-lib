// fix331-1519 — HB-795 addendum 110: a status-store
// lookup naming a group or channel author answered an
// empty list, indistinguishable from an author with no
// status. The save paths refuse non-user authors; the
// lookup now refuses them structured too.

import assert from 'node:assert/strict'
import test from 'node:test'

import { makeStatusStore } from '../dist/esm/services/status-store.js'

const hasCode = (code) => (err) => err && err.code === code

test('fix1519: group and channel lookup authors refuse structured instead of answering empty', () => {
	const store = makeStatusStore()
	store.saveStatus({ id: 'S1', author: '628111@s.whatsapp.net', timestamp: 1700000000, content: { text: 'halo' } })
	assert.throws(() => store.getStatuses('120363000000000000@g.us'), hasCode('runtime/status-invalid-entry'))
	assert.throws(() => store.getStatuses('120363000000000000@newsletter'), hasCode('runtime/status-invalid-entry'))
	assert.throws(() => store.getStatuses('status@broadcast'), hasCode('runtime/status-invalid-entry'))
})

test('fix1519 control: user lookups still answer, including device spellings', () => {
	const store = makeStatusStore()
	store.saveStatus({ id: 'S1', author: '628111@s.whatsapp.net', timestamp: 1700000000, content: { text: 'halo' } })
	assert.equal(store.getStatuses('628111@s.whatsapp.net').length, 1)
	assert.equal(store.getStatuses('628111:5@s.whatsapp.net').length, 1, 'a device-spelled lookup finds the post')
	assert.equal(store.getStatuses('628222@s.whatsapp.net').length, 0, 'a user with no post still answers empty')
	assert.equal(store.getStatuses().length, 1, 'an absent author still lists all')
})

test('fix1519 control: a non-digit user spelling still answers empty (no post can occupy it)', () => {
	const store = makeStatusStore()
	assert.equal(store.getStatuses('a@s.whatsapp.net').length, 0)
})
