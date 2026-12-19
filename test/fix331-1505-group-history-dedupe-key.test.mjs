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

test('device and bare spellings of one author select once', () => {
	const selected = selectGroupHistoryMessages([
		cand('M1', '628111:5@s.whatsapp.net'),
		cand('M1', '628111@s.whatsapp.net')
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
	const selected = selectGroupHistoryMessages([
		cand('a:b', 'c', NOW - 2000),
		cand('a', 'b:c', NOW - 1000)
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
