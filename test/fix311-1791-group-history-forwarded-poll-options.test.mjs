// fix311-1791 — HB-795 addendum 129: buildPollAddOptionLists
// recognised a forwarded poll by its unwrapped kind but
// read the pollCreation slot at the top level, so forwarded
// polls produced no add-option list. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { buildPollAddOptionLists, selectGroupHistoryMessages } from '../dist/esm/services/group-history.js'

const NOW = 1_800_000_000_000
const candidate = (id, content) => ({
	id,
	participant: '628111@s.whatsapp.net',
	fromMe: false,
	timestampMs: NOW - 1000,
	content
})
const poll = { pollCreation: { name: 'Lunch?', options: ['A', 'B'] } }

test('fix1791: a forwarded poll yields its add-option list', () => {
	const selected = selectGroupHistoryMessages([
		candidate('direct', poll),
		candidate('forwarded', { forward: { content: poll } }),
		candidate('double', { forward: { content: { forward: { content: poll } } } })
	], NOW)
	assert.equal(selected.length, 3)
	const lists = buildPollAddOptionLists(selected)
	assert.equal(lists.length, 3, 'direct and forwarded polls all list')
	for (const list of lists) {
		assert.deepEqual(list.options, ['A', 'B'])
	}
})
