// fix1505 (HB-795 addendum 109): the group-history selection dedupe
// key interpolated the participant verbatim behind a ':' separator,
// so one message arriving under two spellings of its author (device
// form, hosted twin) selected twice, and two distinct messages whose
// id/participant split collided across the separator selected once.
import assert from 'node:assert/strict'
import test from 'node:test'
import { selectGroupHistoryMessages } from '../dist/esm/services/group-history.js'

const NOW = 1700000000000
const cand = (id, participant, ts = NOW - 1000) => ({ id, participant, fromMe: false, timestampMs: ts, content: { text: 'halo' } })

test('hosted.lid and lid spellings of one author select once', () => {
	// fix2077 (batch 3.1.4): a candidate participant must be a
	// canonical user address, so the device spelling this
	// test used now refuses at the candidate gate; the
	// spelling fold is exercised with the hosted.lid twin.
	assert.throws(
		() => selectGroupHistoryMessages([cand('M1', '628111:5@s.whatsapp.net')], NOW),
		(err) => err.code === 'group-history/invalid-input'
	)
	const selected = selectGroupHistoryMessages([
		cand('M1', '628111@hosted.lid'),
		cand('M1', '628111@lid')
	], NOW)
	assert.equal(selected.length, 1)
})

test('hosted and plain spellings of one author select once', () => {
	const selected = selectGroupHistoryMessages([
		cand('M1', '628111@hosted'),
		cand('M1', '628111@s.whatsapp.net')
	], NOW)
	assert.equal(selected.length, 1)
})

test('a separator collision does not suppress a distinct message', () => {
	// fix2077 (batch 3.1.4): the original collision pair
	// ('c' vs 'b:c' participants) is no longer admissible —
	// a participant is a canonical user address with no
	// separator to collide across — so that pair now
	// refuses, and a colon-bearing id beside a plain id
	// from another author still selects both messages.
	assert.throws(
		() => selectGroupHistoryMessages([cand('a:b', 'c', NOW - 2000), cand('a', 'b:c', NOW - 1000)], NOW),
		(err) => err.code === 'group-history/invalid-input'
	)
	const selected = selectGroupHistoryMessages([
		cand('a:b', '628111@s.whatsapp.net', NOW - 2000),
		cand('a', '628222@s.whatsapp.net', NOW - 1000)
	], NOW)
	assert.equal(selected.length, 2)
	assert.deepEqual(selected.map((c) => c.id).sort(), ['a', 'a:b'])
})

test('control: an exact duplicate still selects once', () => {
	const selected = selectGroupHistoryMessages([
		cand('M1', '628111@s.whatsapp.net'),
		cand('M1', '628111@s.whatsapp.net')
	], NOW)
	assert.equal(selected.length, 1)
})
