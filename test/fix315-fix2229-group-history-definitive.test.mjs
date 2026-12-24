// fix2229 (HB-795 addendum 152): a history candidate
// list, candidate, content record or byte payload carrying
// acknowledged:false or a non-empty error beside lawful
// material still selected, compressed or opened for the
// share; only the candidate's own boolean error flag
// judged before. Every level now takes the
// group-history/invalid-input verdict, while error:true
// keeps its recorded skip. Offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { compressGroupHistory, decompressGroupHistory, selectGroupHistoryMessages } from '../dist/esm/services/group-history.js'

const NOW = 1_800_000_000_000
const candidate = (overrides = {}) => ({
	id: 'msg-1',
	participant: '628111@s.whatsapp.net',
	fromMe: false,
	timestampMs: NOW - 1000,
	content: { image: {} },
	...overrides
})

const invalidInput = (error) => error.code === 'group-history/invalid-input'

test('fix2229: control — a lawful candidate selects', () => {
	assert.equal(selectGroupHistoryMessages([candidate()], NOW).length, 1)
})

test('fix2229: contrast — an error:true candidate keeps its recorded skip', () => {
	assert.equal(selectGroupHistoryMessages([candidate({ error: true })], NOW).length, 0)
})

const refusedSelections = [
	['candidate list with a non-empty error', () => {
		const list = [candidate()]
		list.error = 'refused'
		return selectGroupHistoryMessages(list, NOW)
	}],
	['candidate list acknowledged:false', () => {
		const list = [candidate()]
		list.acknowledged = false
		return selectGroupHistoryMessages(list, NOW)
	}],
	['candidate acknowledged:false', () => selectGroupHistoryMessages([candidate({ acknowledged: false })], NOW)],
	['content with a non-empty error', () => selectGroupHistoryMessages([candidate({ content: { image: {}, error: 'refused' } })], NOW)],
	['content acknowledged:false', () => selectGroupHistoryMessages([candidate({ content: { image: {}, acknowledged: false } })], NOW)]
]

for (const [label, run] of refusedSelections) {
	test(`fix2229: selection refuses on ${label}`, () => {
		assert.throws(run, invalidInput)
	})
}

test('fix2229: control — lawful bytes compress and open round-trip', () => {
	const plain = new TextEncoder().encode('hello history')
	const compressed = compressGroupHistory(plain)
	assert.deepEqual(decompressGroupHistory(compressed), plain)
})

const refusedBytes = [
	['compress payload with a non-empty error', () => {
		const bytes = new TextEncoder().encode('hello history')
		bytes.error = 'refused'
		return compressGroupHistory(bytes)
	}],
	['compress payload acknowledged:false', () => {
		const bytes = new TextEncoder().encode('hello history')
		bytes.acknowledged = false
		return compressGroupHistory(bytes)
	}],
	['decompress payload with a non-empty error', () => {
		const bytes = compressGroupHistory(new TextEncoder().encode('hello history'))
		bytes.error = 'refused'
		return decompressGroupHistory(bytes)
	}],
	['decompress payload acknowledged:false', () => {
		const bytes = compressGroupHistory(new TextEncoder().encode('hello history'))
		bytes.acknowledged = false
		return decompressGroupHistory(bytes)
	}]
]

for (const [label, run] of refusedBytes) {
	test(`fix2229: bytes refuse on ${label}`, () => {
		assert.throws(run, invalidInput)
	})
}
