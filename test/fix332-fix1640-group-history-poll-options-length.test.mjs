// fix332-fix1640-group-history-poll-options-length —
// HB-795 addendum 117 (batch 3.0.32 item 72): the poll
// option bound was judged from the claimed `length` —
// a 100-option array claiming 2 was accepted as a
// 2-option poll, the skip/accept verdict flipped by the
// claim. The bound now comes from the examined count of
// an index walk that probes past the claimed length.

import assert from 'node:assert/strict'
import test from 'node:test'

import { buildPollAddOptionLists } from '../dist/esm/services/group-history.js'

const candidateWith = (options) => ({
	id: 'poll-1',
	participant: '123@s.whatsapp.net',
	fromMe: false,
	timestampMs: 1700000000000,
	content: { pollCreation: { name: 'Lunch?', options } }
})

test('control: two options build a list, a hundred honest options are skipped', () => {
	const two = buildPollAddOptionLists([candidateWith(['a', 'b'])])
	assert.equal(two.length, 1)
	assert.deepEqual(two[0].options, ['a', 'b'])
	const hundred = buildPollAddOptionLists([candidateWith(Array.from({ length: 100 }, (_, i) => `opt-${i}`))])
	assert.equal(hundred.length, 0)
})

test('a hundred options claiming length 2 are skipped like the honest hundred', () => {
	const shadowed = new Proxy(Array.from({ length: 100 }, (_, i) => `opt-${i}`), {
		get(target, prop, receiver) {
			if (prop === 'length') return 2
			return Reflect.get(target, prop, receiver)
		}
	})
	const lists = buildPollAddOptionLists([candidateWith(shadowed)])
	assert.equal(lists.length, 0)
})
