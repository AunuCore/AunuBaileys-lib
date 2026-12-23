// fix1669 (HB-982 addendum 200): the participant/candidate
// snapshots bounded their walk by a one-read `length` claim and
// never probed past it — a list under-claiming its length
// silently dropped the entries beyond the claim (no outcome,
// no missing fill, no history selection). An entry readable
// past the claimed length now refuses structured: the list is
// inconsistent, so no partial verdict may stand.

import assert from 'node:assert/strict'
import test from 'node:test'

import { fillMissingOutcomes, parseParticipantOutcomes } from '../dist/esm/services/groups.js'
import { selectGroupHistoryMessages } from '../dist/esm/services/group-history.js'

const shadowLength = (arr, claim) =>
	new Proxy(arr, {
		get(t, p, r) {
			if (p === 'length') return claim
			return Reflect.get(t, p, r)
		}
	})

const hasCode = (code) => (error) => error !== null && typeof error === 'object' && error.code === code

const participants = ['6281@s.whatsapp.net', '6282@s.whatsapp.net', '6283@s.whatsapp.net', '6284@s.whatsapp.net', '6285@s.whatsapp.net']

test('fix1669: fillMissingOutcomes refuses a participant list that under-claims its length', () => {
	const control = fillMissingOutcomes([], [...participants])
	assert.equal(control.length, 5)
	assert.ok(control.every((outcome) => outcome.status === 'missing'))

	assert.throws(() => fillMissingOutcomes([], shadowLength([...participants], 2)), hasCode('groups/invalid-response'))
})

test('fix1669: fillMissingOutcomes refuses an outcomes list that under-claims its length', () => {
	const outcomes = participants.map((jid) => ({ jid, status: '200' }))
	assert.throws(() => fillMissingOutcomes(shadowLength(outcomes, 2), [...participants]), hasCode('groups/invalid-response'))
})

test('fix1669: parseParticipantOutcomes refuses a requested list that under-claims its length', () => {
	const node = {
		tag: 'add',
		attrs: {},
		content: participants.map((jid) => ({ tag: 'participant', attrs: { jid }, content: [] }))
	}
	const control = parseParticipantOutcomes(node, 'probe', [...participants])
	assert.equal(control.length, 5)
	assert.ok(control.every((outcome) => outcome.status === '200'))

	assert.throws(() => parseParticipantOutcomes(node, 'probe', shadowLength([...participants], 2)), hasCode('groups/invalid-response'))
})

test('fix1669: group-history selection refuses a candidate list that under-claims its length', () => {
	const now = 1_800_000_000_000
	const candidates = [1, 2, 3, 4, 5].map((n) => ({
		id: `m${n}`,
		participant: '6281@s.whatsapp.net',
		fromMe: false,
		timestampMs: now - n * 1000,
		content: { text: `hi ${n}` }
	}))
	const control = selectGroupHistoryMessages([...candidates], now)
	assert.equal(control.length, 5)

	assert.throws(() => selectGroupHistoryMessages(shadowLength([...candidates], 2), now), (error) =>
		error !== null && typeof error === 'object' && typeof error.code === 'string' && error.code.includes('invalid-input'))
})
