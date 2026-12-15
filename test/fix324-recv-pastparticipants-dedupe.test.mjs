// Fix 3.0.24 regression tests — HB-982 addendum 113:
// the pastParticipants dedupe key was the record's bytes
// joined into a string (a 2 MiB record materialised a
// 4M-char key per history chunk), and non-bytes entries
// passed verbatim into the Uint8Array[] payload. Entries
// are now shape-validated at the boundary, copied
// intrinsically, and deduped by bytewise comparison —
// no per-byte string is ever built. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { processHistoryDocument } from '../dist/esm/services/history-pipeline.js'

const baseDocument = (pastParticipants) => ({
	syncType: 3,
	conversations: [],
	statusV3Messages: [],
	pushnames: [],
	pastParticipants,
	phoneNumberToLidMappings: []
})

test('HB-982 add. 113: duplicate records dedupe by bytes, first copy wins', () => {
	const a = new Uint8Array([1, 2, 3])
	const aCopy = new Uint8Array([1, 2, 3])
	const b = new Uint8Array([1, 2, 4])
	const processed = processHistoryDocument(baseDocument([a, aCopy, b, a]))
	assert.equal(processed.pastParticipants.length, 2)
	assert.deepEqual([...processed.pastParticipants[0]], [1, 2, 3])
	assert.deepEqual([...processed.pastParticipants[1]], [1, 2, 4])
})

test('HB-982 add. 113: non-bytes entries never reach the payload', () => {
	const processed = processHistoryDocument(
		baseDocument([new Uint8Array([9]), 'not-bytes', [1, 2], null, 42, { length: 3 }, undefined])
	)
	assert.equal(processed.pastParticipants.length, 1)
	assert.ok(processed.pastParticipants[0] instanceof Uint8Array)
	assert.deepEqual([...processed.pastParticipants[0]], [9])
})

test('HB-982 add. 113: a large record dedupes without a per-byte key and surfaces as a copy', () => {
	const big = new Uint8Array(2 * 1024 * 1024).fill(7)
	const bigCopy = new Uint8Array(big)
	const processed = processHistoryDocument(baseDocument([big, bigCopy]))
	assert.equal(processed.pastParticipants.length, 1, 'the 2 MiB duplicate collapses')
	assert.equal(processed.pastParticipants[0].length, big.length)
	assert.notEqual(processed.pastParticipants[0], big, 'the payload never aliases the document array')
	big[0] = 99
	assert.equal(processed.pastParticipants[0][0], 7, 'later document mutation cannot rewrite the payload')
})

test('HB-982 add. 113: distinct large records both survive', () => {
	const a = new Uint8Array(1024 * 1024).fill(1)
	const b = new Uint8Array(1024 * 1024).fill(1)
	b[b.length - 1] = 2
	const processed = processHistoryDocument(baseDocument([a, b]))
	assert.equal(processed.pastParticipants.length, 2, 'a last-byte difference is a different record')
})

test('HB-982 add. 113: an unreadable bytes entry drops instead of escaping raw', () => {
	const { proxy, revoke } = Proxy.revocable(new Uint8Array([1, 2]), {})
	revoke()
	const processed = processHistoryDocument(baseDocument([proxy, new Uint8Array([3])]))
	assert.equal(processed.pastParticipants.length, 1)
	assert.deepEqual([...processed.pastParticipants[0]], [3])
})
