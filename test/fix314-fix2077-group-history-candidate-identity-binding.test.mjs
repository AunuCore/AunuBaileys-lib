// fix2077 (HB-849 addendum 39): a history candidate's id and
// participant took only a string/length check, so a
// whitespace id and a newsletter/group/'0@…' participant were
// selected into the share. The id is a clean identifier and
// the participant a canonical user address now. Offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { selectGroupHistoryMessages } from '../dist/esm/services/group-history.js'

const NOW = 1_800_000_000_000
const candidate = (overrides = {}) => ({
	id: 'msg-1',
	participant: '628111@s.whatsapp.net',
	fromMe: false,
	timestampMs: NOW - 1000,
	content: { image: {} },
	...overrides
})
const invalidInput = (err) => err.code === 'group-history/invalid-input'

for (const participant of ['120363999@newsletter', '123@g.us', '0@s.whatsapp.net', '00628111@s.whatsapp.net', '628111:5@s.whatsapp.net']) {
	test(`fix2077: ghost participant ${participant} refuses`, () => {
		assert.throws(() => selectGroupHistoryMessages([candidate({ participant })], NOW), invalidInput)
	})
}

test('fix2077: a whitespace/control id refuses', () => {
	assert.throws(() => selectGroupHistoryMessages([candidate({ id: ' a b\nc ' })], NOW), invalidInput)
})

test('fix2077 control: a clean candidate still selects', () => {
	const selected = selectGroupHistoryMessages(
		[candidate(), candidate({ id: 'msg-2', participant: '999888@lid' })],
		NOW
	)
	assert.deepEqual(
		selected.map((entry) => entry.id),
		['msg-1', 'msg-2']
	)
})
