// fix331-1553 — HB-982 addendum 190: fillMissingOutcomes
// walked both lists unbounded and pushed without a cap
// (200,000 participants grew the caller's array whole).

import assert from 'node:assert/strict'
import test from 'node:test'

import { fillMissingOutcomes } from '../dist/esm/services/groups.js'

const hasCode = (code) => (err) => err && err.code === code

test('fix1553: a 200,000-participant fill refuses structured and leaves the array untouched', () => {
	const outcomes = []
	const participants = Array.from({ length: 200000 }, (_, i) => `${1000000000 + i}@s.whatsapp.net`)
	assert.throws(() => fillMissingOutcomes(outcomes, participants), hasCode('groups/invalid-response'))
	assert.equal(outcomes.length, 0, 'no partial fill lands before the refusal')
})

test('fix1553: a fill past the participant cap refuses structured', () => {
	const outcomes = []
	const participants = Array.from({ length: 2000 }, (_, i) => `${1000000000 + i}@s.whatsapp.net`)
	assert.throws(() => fillMissingOutcomes(outcomes, participants), hasCode('groups/invalid-response'))
	assert.equal(outcomes.length, 0)
})

test('fix1553 control: an ordinary fill still completes', () => {
	const outcomes = fillMissingOutcomes([], ['628111@s.whatsapp.net'])
	assert.equal(outcomes.length, 1)
	assert.equal(outcomes[0].status, 'missing')
	const partial = fillMissingOutcomes([{ jid: '628111@s.whatsapp.net', status: '200' }], ['628111@s.whatsapp.net', '628222@s.whatsapp.net'])
	assert.equal(partial.length, 2)
	assert.equal(partial[1].status, 'missing')
})
