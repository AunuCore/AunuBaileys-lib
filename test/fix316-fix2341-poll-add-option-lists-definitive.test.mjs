// fix2341 (HB-795 addendum 157): a pollCreation record or
// its options array carrying a definitive refusal field
// beside lawful material still built its add-option list,
// although the candidate and content above it were already
// judged (fix2229). The poll now skips like a ghost poll.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { buildPollAddOptionLists } from '../dist/esm/services/group-history.js'

const candidate = (id, pollCreation) => ({
	id,
	participant: '628111@s.whatsapp.net',
	fromMe: false,
	timestampMs: 1_800_000_000_000,
	content: { pollCreation }
})
const lawfulPoll = () => ({ name: 'Lunch?', options: ['Rice', 'Noodles'] })

test('fix2341 control: a lawful poll builds its add-option list', () => {
	assert.deepEqual(buildPollAddOptionLists([candidate('msg1', lawfulPoll())]), [
		{ pollMessageId: 'msg1', name: 'Lunch?', options: ['Rice', 'Noodles'] }
	])
	const emptyError = lawfulPoll()
	emptyError.error = 0
	assert.equal(buildPollAddOptionLists([candidate('msg1', emptyError)]).length, 1)
})

test('fix2341: a definitive pollCreation record or options array builds no list', () => {
	for (const extra of [{ error: 'not issued' }, { acknowledged: false }]) {
		const record = Object.assign(lawfulPoll(), extra)
		assert.deepEqual(buildPollAddOptionLists([candidate('msg1', record)]), [], JSON.stringify(extra))

		const poll = lawfulPoll()
		poll.options = Object.assign(['Rice', 'Noodles'], extra)
		assert.deepEqual(buildPollAddOptionLists([candidate('msg1', poll)]), [], JSON.stringify(extra))
	}
})

test('fix2341 contrast: a ghost poll builds no list, refused content refuses', () => {
	assert.deepEqual(buildPollAddOptionLists([candidate('msg1', {})]), [])
	assert.throws(
		() =>
			buildPollAddOptionLists([
				{
					id: 'msg1',
					participant: '628111@s.whatsapp.net',
					fromMe: false,
					timestampMs: 1_800_000_000_000,
					content: { pollCreation: lawfulPoll(), error: 'not issued' }
				}
			]),
		(err) => err.code === 'group-history/invalid-input'
	)
})

test('fix2341: a lawful poll behind a definitive one still lists', () => {
	const refused = Object.assign(lawfulPoll(), { error: 'not issued' })
	assert.deepEqual(buildPollAddOptionLists([candidate('msg1', refused), candidate('msg2', lawfulPoll())]), [
		{ pollMessageId: 'msg2', name: 'Lunch?', options: ['Rice', 'Noodles'] }
	])
})
