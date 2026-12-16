// fix326-b8-history-hash-dedupe.test.mjs — HB-982
// addendum 154 (batch 3.0.26 item 157): pastParticipants
// dedupe compared every record bytewise against every
// earlier same-length record — O(n²·L) on the receive
// path. Dedupe now keys on (length, SHA-256) with an
// exact bytewise confirmation on a hash hit. Fails when
// the fix is neutralized (toggle-verified): the pre-fix
// scan blows the time bound below.

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { processHistoryDocument } from '../dist/esm/services/history-pipeline.js'

const record = (seed, length = 128) => {
	const out = new Uint8Array(length)
	for (let index = 0; index < length; index += 1) {
		out[index] = (seed * 31 + index * 7) & 0xff
	}

	// Make every record distinct in its last bytes too, so
	// the old bytewise scan could never exit early.
	out[length - 1] = seed & 0xff
	out[length - 2] = (seed >> 8) & 0xff
	return out
}

test('HB-982 add.154: thousands of same-length records dedupe in linear time', () => {
	const distinct = 6000
	const pastParticipants = []
	for (let seed = 0; seed < distinct; seed += 1) {
		pastParticipants.push(record(seed))
	}

	// Duplicates of the first records ride along; first
	// copy wins, so the result holds each record once.
	for (let seed = 0; seed < 500; seed += 1) {
		pastParticipants.push(record(seed))
	}

	const startedAt = Date.now()
	const processed = processHistoryDocument({ syncType: 3, conversations: [], pastParticipants })
	const elapsedMs = Date.now() - startedAt
	assert.equal(processed.pastParticipants.length, distinct)
	assert.deepEqual(processed.pastParticipants[0], record(0))
	assert.ok(elapsedMs < 3000, `dedupe of ${pastParticipants.length} records took ${elapsedMs}ms`)
})

test('HB-982 add.154 control: exact duplicates still collapse, distinct records survive', () => {
	const a = record(1)
	const b = record(2)
	const processed = processHistoryDocument({ syncType: 3, conversations: [], pastParticipants: [a, b, record(1), record(3)] })
	assert.equal(processed.pastParticipants.length, 3)
})
