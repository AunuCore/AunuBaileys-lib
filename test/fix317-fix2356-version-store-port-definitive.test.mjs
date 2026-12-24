// fix2356 (HB-975 addendum 113): a lawful storage
// port object, or a lawful read/write/fetchLatest
// function, carrying a definitive field was accepted
// by createVersionStore and resolve() ran through it
// (fix2267 judged the wa-version resolver, not this
// surface). Construction now judges the port and its
// functions. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { createVersionStore } from '../dist/esm/services/version-store.js'

const lawfulStorage = () => ({ read: async () => undefined, write: async () => {} })
const lawfulFetchLatest = () => async () => [2, 3000, 999]

const definitiveFields = [
	['error', 'store unavailable'],
	['errors', [{ message: 'store unavailable' }]],
	['acknowledged', false]
]

for (const [field, value] of definitiveFields) {
	test(`fix2356: storage port object with a definitive ${field} field refuses version-invalid-options`, () => {
		const storage = lawfulStorage()
		storage[field] = value
		assert.throws(
			() => createVersionStore({ storage, fetchLatest: lawfulFetchLatest() }),
			(err) => err.code === 'runtime/version-invalid-options'
		)
	})

	test(`fix2356: storage read function with a definitive ${field} field refuses version-invalid-options`, () => {
		const read = async () => undefined
		read[field] = value
		assert.throws(
			() => createVersionStore({ storage: { read, write: async () => {} }, fetchLatest: lawfulFetchLatest() }),
			(err) => err.code === 'runtime/version-invalid-options'
		)
	})

	test(`fix2356: storage write function with a definitive ${field} field refuses version-invalid-options`, () => {
		const write = async () => {}
		write[field] = value
		assert.throws(
			() => createVersionStore({ storage: { read: async () => undefined, write }, fetchLatest: lawfulFetchLatest() }),
			(err) => err.code === 'runtime/version-invalid-options'
		)
	})

	test(`fix2356: fetchLatest function with a definitive ${field} field refuses version-invalid-options`, () => {
		const fetchLatest = lawfulFetchLatest()
		fetchLatest[field] = value
		assert.throws(
			() => createVersionStore({ storage: lawfulStorage(), fetchLatest }),
			(err) => err.code === 'runtime/version-invalid-options'
		)
	})
}

test('fix2356 control: lawful storage and fetchLatest still resolve', async () => {
	const store = createVersionStore({ storage: lawfulStorage(), fetchLatest: lawfulFetchLatest() })
	assert.deepEqual(await store.resolve(), [2, 3000, 999])
})

test('fix2356 control: empty definitive spellings stay lawful in this domain', async () => {
	const storage = lawfulStorage()
	storage.error = 0
	const store = createVersionStore({ storage, fetchLatest: lawfulFetchLatest() })
	assert.deepEqual(await store.resolve(), [2, 3000, 999])
})

test('fix2356 contrast: error-only storage and fetchLatest keep version-invalid-options', () => {
	assert.throws(
		() => createVersionStore({ storage: { error: 'store unavailable' }, fetchLatest: lawfulFetchLatest() }),
		(err) => err.code === 'runtime/version-invalid-options'
	)
	assert.throws(
		() => createVersionStore({ storage: lawfulStorage(), fetchLatest: { error: 'store unavailable' } }),
		(err) => err.code === 'runtime/version-invalid-options'
	)
})
