// fix332-fix1637-group-history-inner-read-guard —
// HB-1004 addendum 387 (batch 3.0.32 item 69): the inner
// content reads in group-history ran bare between guarded
// reads — a slot getter answering the first read and
// throwing on the inner read made selection throw a raw
// TypeError instead of skipping the candidate. Both inner
// reads now sit under a try that answers skip/continue.

import assert from 'node:assert/strict'
import test from 'node:test'

import { buildPollAddOptionLists, selectGroupHistoryMessages } from '../dist/esm/services/group-history.js'

const NOW = 1700000000000
const baseCandidate = (content) => ({
	id: 'm-1',
	participant: '123@s.whatsapp.net',
	fromMe: false,
	timestampMs: NOW - 1000,
	content
})

test('control: plain content is selected and builds its poll list', () => {
	const selected = selectGroupHistoryMessages([baseCandidate({ text: { body: 'hi' } })], NOW)
	assert.equal(selected.length, 1)
	const lists = buildPollAddOptionLists([baseCandidate({ pollCreation: { name: 'Lunch?', options: ['a', 'b'] } })])
	assert.equal(lists.length, 1)
	assert.deepEqual(lists[0].options, ['a', 'b'])
})

test('a slot getter throwing on the inner read skips the candidate instead of throwing raw', () => {
	let reads = 0
	const content = {}
	Object.defineProperty(content, 'text', {
		enumerable: true,
		get() {
			reads += 1
			if (reads >= 2) throw new TypeError('inner boom')
			return { body: 'hi' }
		}
	})
	const selected = selectGroupHistoryMessages([baseCandidate(content)], NOW)
	assert.equal(selected.length, 0)
})

test('a pollCreation getter throwing on the inner read skips the poll list', () => {
	// The poll inner read is the first slot read on this
	// path (the kind judgement reads keys, not the value),
	// so the getter throws from the first read.
	let reads = 0
	const content = {}
	Object.defineProperty(content, 'pollCreation', {
		enumerable: true,
		get() {
			reads += 1
			throw new TypeError('poll inner boom')
		}
	})
	const lists = buildPollAddOptionLists([baseCandidate(content)])
	assert.equal(lists.length, 0)
})
