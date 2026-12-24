// fix2355 (HB-872 addendum 8): a lawful version array
// carrying a definitive field was accepted by the
// public compareVersions / newerVersion helpers
// (fix2195/fix2208 judged only the fetch answers).
// The helpers now judge the array itself. Fully
// offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { compareVersions, newerVersion } from '../dist/esm/services/version-store.js'

const withDefinitive = (version, field, value) => {
	const answer = [...version]
	answer[field] = value
	return answer
}

const definitiveFields = [
	['error', 'version unavailable'],
	['errors', [{ message: 'version unavailable' }]],
	['acknowledged', false]
]

for (const [field, value] of definitiveFields) {
	test(`fix2355: compareVersions left array with a definitive ${field} field refuses version-invalid`, () => {
		assert.throws(
			() => compareVersions(withDefinitive([2, 3000, 999], field, value), [2, 3000, 1]),
			(err) => err.code === 'runtime/version-invalid'
		)
	})

	test(`fix2355: compareVersions right array with a definitive ${field} field refuses version-invalid`, () => {
		assert.throws(
			() => compareVersions([2, 3000, 999], withDefinitive([2, 3000, 1], field, value)),
			(err) => err.code === 'runtime/version-invalid'
		)
	})

	test(`fix2355: newerVersion array with a definitive ${field} field refuses version-invalid`, () => {
		assert.throws(
			() => newerVersion([2, 3000, 1], withDefinitive([2, 3000, 999], field, value)),
			(err) => err.code === 'runtime/version-invalid'
		)
	})
}

test('fix2355 control: plain version arrays still compare and pick the newer', () => {
	assert.equal(compareVersions([2, 3000, 999], [2, 3000, 1]), 998)
	assert.deepEqual(newerVersion([2, 3000, 1], [2, 3000, 999]), [2, 3000, 999])
})

test('fix2355 control: empty definitive spellings stay lawful in this domain', () => {
	for (const empty of [0, '', []]) {
		assert.equal(compareVersions(withDefinitive([2, 3000, 999], 'error', empty), [2, 3000, 1]), 998)
	}
})

test('fix2355 contrast: an error-only version keeps version-invalid', () => {
	assert.throws(
		() => compareVersions({ error: 'version unavailable' }, [2, 3000, 1]),
		(err) => err.code === 'runtime/version-invalid'
	)
})
