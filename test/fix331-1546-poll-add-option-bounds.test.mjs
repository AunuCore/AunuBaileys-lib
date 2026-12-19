// fix331-1546 — HB-982 addendum 187: poll add-option
// lists carried unbounded options and name text (5,000
// options, a 100,000-char name) into the history share.

import assert from 'node:assert/strict'
import test from 'node:test'

import { buildPollAddOptionLists } from '../dist/esm/services/group-history.js'

const NOW = 1_800_000_000_000
const poll = (name, options) => ({
	id: 'p1',
	participant: '628111@s.whatsapp.net',
	fromMe: false,
	timestampMs: NOW - 1000,
	content: { pollCreation: { name, options } }
})

test('fix1546: a poll past the option bound states no add-option list', () => {
	const lists = buildPollAddOptionLists([poll('Q', Array.from({ length: 5000 }, (_, i) => `opt${i}`))])
	assert.equal(lists.length, 0, 'a 5,000-option poll is past the catalog bound and is skipped')
})

test('fix1546: an overlong poll name states no add-option list', () => {
	const lists = buildPollAddOptionLists([poll('x'.repeat(100000), ['a', 'b'])])
	assert.equal(lists.length, 0)
})

test('fix1546: an overlong option is dropped from the list', () => {
	const lists = buildPollAddOptionLists([poll('Q', ['a', 'y'.repeat(5000), 'b'])])
	assert.equal(lists.length, 1)
	assert.deepEqual(lists[0].options, ['a', 'b'])
})

test('fix1546 control: an ordinary poll lists whole', () => {
	const lists = buildPollAddOptionLists([poll('Q', ['a', 'b'])])
	assert.equal(lists.length, 1)
	assert.equal(lists[0].name, 'Q')
	assert.deepEqual(lists[0].options, ['a', 'b'])
})
