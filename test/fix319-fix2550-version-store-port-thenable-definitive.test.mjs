// fix2550 (HB-872 addendum 15): a lawful version inside a
// definitive thenable answer from a version-store port
// (storage read/write, fetchLatest) was still adopted and
// persisted as the monotonic floor. The answer thenable is
// judged at every adoption level before it is adopted: a
// refused fetch takes the version-invalid verdict an
// error-only fetch answer takes, a refused read reads as
// nothing stored, and a refused write stays pending for
// repair. Empty definitive spellings stay lawful. Fully
// offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { createVersionStore } from '../dist/esm/services/version-store.js'

const DEFINITIVE = [
	['error', 'port unavailable'],
	['errors', [{ message: 'port unavailable' }]],
	['acknowledged', false]
]
const EMPTY = [{ acknowledged: true }, { error: 0 }, { error: '' }, { errors: [] }]

const thenable = (value, fields = {}) => ({
	...fields,
	then(onFulfilled) {
		onFulfilled(value)
	}
})
// The lawful value rides a definitive thenable, itself the
// fulfilment of the answer thenable the port returns.
const nestedDefinitive = (value, field, extra) => thenable(thenable(value, { [field]: extra }))
const nestedLawful = (value, fields) => thenable(thenable(value, fields))

const versionInvalid = (err) => err && err.code === 'runtime/version-invalid'

for (const [field, value] of DEFINITIVE) {
	test(`fix2550: fetchLatest definitive thenable (${field}) refuses version-invalid and persists nothing`, async () => {
		let writes = 0
		const storage = {
			read: () => Promise.resolve(JSON.stringify({ version: [2, 3000, 900] })),
			write: () => {
				writes += 1
				return Promise.resolve(undefined)
			}
		}
		const store = createVersionStore({ storage, fetchLatest: () => nestedDefinitive([2, 3000, 999], field, value) })
		await assert.rejects(store.resolve(), versionInvalid)
		assert.equal(writes, 0)
		assert.deepEqual(await store.remembered(), [2, 3000, 900], 'the old floor survives')
	})

	test(`fix2550: storage read definitive thenable (${field}) reads as nothing stored`, async () => {
		const storage = {
			read: () => nestedDefinitive(JSON.stringify({ version: [2, 3000, 900] }), field, value),
			write: () => Promise.resolve(undefined)
		}
		const store = createVersionStore({ storage, fetchLatest: () => Promise.resolve([2, 3000, 999]) })
		assert.equal(await store.remembered(), undefined)
		assert.deepEqual(await store.resolve(), [2, 3000, 999])
	})

	test(`fix2550: storage write definitive thenable (${field}) stays pending and repairs`, async () => {
		let stored
		let writes = 0
		let armed = true
		const storage = {
			read: () => Promise.resolve(stored),
			write: (text) => {
				writes += 1
				if (armed) {
					armed = false
					return nestedDefinitive(undefined, field, value)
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

test('fix2550 control: lawful nested thenable answers resolve and persist', async () => {
	let stored
	const storage = {
		read: () => thenable(stored),
		write: (text) => {
			stored = text
			return thenable(undefined)
		}
	}
	const store = createVersionStore({ storage, fetchLatest: () => thenable([2, 3000, 999]) })
	assert.deepEqual(await store.resolve(), [2, 3000, 999])
	assert.deepEqual(JSON.parse(stored), { version: [2, 3000, 999] })
	assert.deepEqual(await store.remembered(), [2, 3000, 999])
})

for (const fields of EMPTY) {
	test(`fix2550 control: empty definitive spelling ${JSON.stringify(fields)} on the answer thenable stays lawful`, async () => {
		const storage = {
			read: () => nestedLawful(undefined, fields),
			write: () => nestedLawful(undefined, fields)
		}
		const store = createVersionStore({ storage, fetchLatest: () => nestedLawful([2, 3000, 999], fields) })
		assert.deepEqual(await store.resolve(), [2, 3000, 999])
	})
}

test('fix2550 contrast: a direct definitive thenable fetch answer keeps version-invalid', async () => {
	const storage = {
		read: () => Promise.resolve(JSON.stringify({ version: [2, 3000, 900] })),
		write: () => Promise.resolve(undefined)
	}
	const store = createVersionStore({ storage, fetchLatest: () => thenable([2, 3000, 999], { error: 'port unavailable' }) })
	await assert.rejects(store.resolve(), versionInvalid)
})

test('fix2550 contrast: an error-only fetch answer keeps version-invalid', async () => {
	const storage = { read: async () => undefined, write: async () => {} }
	const store = createVersionStore({ storage, fetchLatest: () => Promise.resolve({ error: 'port unavailable' }) })
	await assert.rejects(store.resolve(), versionInvalid)
})
