// fix2076 (HB-982 addendum 241): decompressGroupHistory
// copied a compressed payload of any size whole before the
// plain-size verdict — a valid stream padded to 20 MB opened
// normally. The compressed length caps before the copy.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import {
	GROUP_HISTORY_MAX_COMPRESSED_BYTES,
	compressGroupHistory,
	decompressGroupHistory
} from '../dist/esm/services/group-history.js'

test('fix2076: a padded oversize payload refuses invalid-input before opening', () => {
	const small = compressGroupHistory(new Uint8Array([1, 2, 3]))
	const padded = new Uint8Array(20_000_000)
	padded.set(small)
	assert.throws(() => decompressGroupHistory(padded), (err) => err.code === 'group-history/invalid-input')

	const justOver = new Uint8Array(GROUP_HISTORY_MAX_COMPRESSED_BYTES + 1)
	justOver.set(small)
	assert.throws(() => decompressGroupHistory(justOver), (err) => err.code === 'group-history/invalid-input')
})

test('fix2076 control: a lawful roundtrip still opens', () => {
	const plain = new Uint8Array([9, 8, 7, 6])
	assert.deepEqual(decompressGroupHistory(compressGroupHistory(plain)), plain)
})
