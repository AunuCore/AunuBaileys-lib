// fix2480 (HB-872 addendum 13): a lawful storage
// read/write or fetchLatest answer Promise carrying a
// definitive field on the Promise object itself still
// adopted and persisted the new version as the
// monotonic floor. The settlePort funnel now judges
// the answer carrier: a refused fetch takes the
// version-invalid verdict an error-only fetch answer
// takes, a refused read reads as nothing stored, and
// a refused write stays pending for repair. Fully
// offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { createVersionStore } from '../dist/esm/services/version-store.js'

const definitiveFields = [
	['error', 'port unavailable'],
	['errors', [{ message: 'port unavailable' }]],
	['acknowledged', false]
]

const carrier = (value, field, extra) => {
	const answer = Promise.resolve(value)
	if (field !== undefined) {
		answer[field] = extra
	}
	return answer
}

const versionInvalid = (err) => err && err.code === 'runtime/version-invalid'

for (const [field, value] of definitiveFields) {
	test(`fix2480: fetchLatest answer Promise with a definitive ${field} field refuses version-invalid and persists nothing`, async () => {
		let writes = 0
		const storage = {
			read: () => Promise.resolve(JSON.stringify({ version: [2, 3000, 900] })),
			write: () => {
				writes += 1
				return Promise.resolve(undefined)
			}
		}
		const store = createVersionStore({ storage, fetchLatest: () => carrier([2, 3000, 999], field, value) })
		await assert.rejects(store.resolve(), versionInvalid)
		assert.equal(writes, 0)
		assert.deepEqual(await store.remembered(), [2, 3000, 900], 'the old floor survives')
	})

	test(`fix2480: storage read answer Promise with a definitive ${field} field reads as nothing stored`, async () => {
		const storage = {
			read: () => carrier(JSON.stringify({ version: [2, 3000, 900] }), field, value),
			write: () => Promise.resolve(undefined)
		}
		const store = createVersionStore({ storage, fetchLatest: () => Promise.resolve([2, 3000, 999]) })
		assert.equal(await store.remembered(), undefined)
		assert.deepEqual(await store.resolve(), [2, 3000, 999])
	})

	test(`fix2480: storage write answer Promise with a definitive ${field} field stays pending and repairs`, async () => {
		let stored
		let writes = 0
		let armed = true
		const storage = {
			read: () => Promise.resolve(stored),
			write: (text) => {
				writes += 1
				if (armed) {
					armed = false
					return carrier(undefined, field, value)
				}
				stored = text
				return Promise.resolve(undefined)
			}
		}
		const store = createVersionStore({ storage, fetchLatest: () => Promise.resolve([2, 3000, 999]) })
		assert.deepEqual(await store.resolve(), [2, 3000, 999])
		assert.equal(writes, 1)
		assert.deepEqual(await store.remembered(), [2, 3000, 999])
		assert.equal(writes, 2, 'the refused write is retried by the floor repair')
		assert.deepEqual(JSON.parse(stored), { version: [2, 3000, 999] })
	})
}

test('fix2480 control: lawful port answers still resolve and persist', async () => {
	let stored
	const storage = {
		read: () => Promise.resolve(stored),
		write: (text) => {
			stored = text
			return Promise.resolve(undefined)
		}
	}
	const store = createVersionStore({ storage, fetchLatest: () => Promise.resolve([2, 3000, 999]) })
	assert.deepEqual(await store.resolve(), [2, 3000, 999])
	assert.deepEqual(JSON.parse(stored), { version: [2, 3000, 999] })
	assert.deepEqual(await store.remembered(), [2, 3000, 999])
})

test('fix2480 control: empty definitive spellings on the answer Promise stay lawful', async () => {
	const storage = {
		read: () => carrier(undefined, 'error', ''),
		write: () => carrier(undefined, 'errors', [])
	}
	const store = createVersionStore({ storage, fetchLatest: () => carrier([2, 3000, 999], 'acknowledged', true) })
	assert.deepEqual(await store.resolve(), [2, 3000, 999])
})

test('fix2480 contrast: an error-only fetch answer keeps version-invalid', async () => {
	const storage = { read: async () => undefined, write: async () => {} }
	const store = createVersionStore({ storage, fetchLatest: () => Promise.resolve({ error: 'port unavailable' }) })
	await assert.rejects(store.resolve(), versionInvalid)
})
