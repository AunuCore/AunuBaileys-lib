// fix2549 (HB-1015 addendum 164): a lawful object
// storage client getObject/putObject/deleteObject/
// listObjects answer carried by a custom
// (non-Promise) thenable with a definitive field still stored,
// read, and enumerated. Adoption ran the thenable's then()
// synchronously, dropping the field before the
// post-adoption judgement; the funnel now judges
// the answer carrier before adoption.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { ObjectStorageKeyValueStore } from '../dist/esm/store/auth-state.js'

const definitiveFields = [
	['error', 'object storage unavailable'],
	['errors', [{ message: 'object storage unavailable' }]],
	['acknowledged', false]
]

const emptySpellings = [
	['error', 0],
	['error', ''],
	['errors', []],
	['acknowledged', true]
]

// A custom thenable whose then() deletes its definitive
// field before resolving: the field is present on the
// answer as returned, gone by the time adoption settles,
// so only a judgement before adoption can see it.
const carrier = (value, field, extra, kind) => {
	if (kind === 'nested') {
		return {
			then(resolve) {
				const inner = Promise.resolve(value)
				inner[field] = extra
				resolve(inner)
			}
		}
	}
	if (kind === 'then-fn') {
		const then = (resolve) => resolve(value)
		then[field] = extra
		return { then }
	}
	const answer = {
		then(resolve) {
			delete answer[field]
			resolve(value)
		}
	}
	answer[field] = extra
	return answer
}

const objectClient = () => {
	const rows = new Map()
	const armed = new Map()
	const answer = (method, value) => {
		const extra = armed.get(method)
		if (extra === undefined) {
			return Promise.resolve(value)
		}
		return carrier(value, extra[0], extra[1], extra[2])
	}
	return {
		rows,
		arm(method, field, value, kind) {
			armed.set(method, [field, value, kind])
		},
		getObject(key) {
			return answer('getObject', rows.get(key))
		},
		putObject(key, value) {
			rows.set(key, value)
			return answer('putObject', undefined)
		},
		deleteObject(key) {
			rows.delete(key)
			return answer('deleteObject', undefined)
		},
		listObjects() {
			return answer('listObjects', [...rows.keys()])
		}
	}
}

const backendFailed = (err) => err && err.code === 'auth-state/backend-failed'

for (const [field, value] of definitiveFields) {
	test(`fix2549: putObject answer thenable with a definitive ${field} field refuses backend-failed`, async () => {
		const client = objectClient()
		client.arm('putObject', field, value)
		const store = new ObjectStorageKeyValueStore(client)
		await assert.rejects(store.set('a', '1'), backendFailed)
	})

	test(`fix2549: getObject answer thenable with a definitive ${field} field refuses backend-failed`, async () => {
		const client = objectClient()
		const store = new ObjectStorageKeyValueStore(client)
		await store.set('a', '1')
		client.arm('getObject', field, value)
		await assert.rejects(store.get('a'), backendFailed)
	})

	test(`fix2549: deleteObject answer thenable with a definitive ${field} field refuses backend-failed`, async () => {
		const client = objectClient()
		const store = new ObjectStorageKeyValueStore(client)
		await store.set('a', '1')
		client.arm('deleteObject', field, value)
		await assert.rejects(store.delete('a'), backendFailed)
	})

	test(`fix2549: listObjects answer thenable with a definitive ${field} field refuses backend-failed`, async () => {
		const client = objectClient()
		const store = new ObjectStorageKeyValueStore(client)
		await store.set('a', '1')
		client.arm('listObjects', field, value)
		await assert.rejects(store.list(''), backendFailed)
	})
}

test('fix2479 control: lawful object answers still store, read, and enumerate', async () => {
	const client = objectClient()
	const store = new ObjectStorageKeyValueStore(client)
	await store.set('a', '1')
	assert.equal(await store.get('a'), '1')
	assert.deepEqual(await store.list(''), ['a'])
	await store.delete('a')
	assert.equal(await store.get('a'), undefined)
})

test('fix2479 contrast: an error-only getObject answer keeps corrupt-record', async () => {
	const client = objectClient()
	client.getObject = () => Promise.resolve({ error: 'object storage unavailable' })
	const store = new ObjectStorageKeyValueStore(client)
	await assert.rejects(store.get('a'), (err) => err && err.code === 'auth-state/corrupt-record')
})

test('fix2549: a thenable fulfilling with a definitive Promise refuses backend-failed', async () => {
	const client = objectClient()
	const store = new ObjectStorageKeyValueStore(client)
	await store.set('a', '1')
	client.arm('getObject', 'error', 'unavailable', 'nested')
	await assert.rejects(store.get('a'), backendFailed)
})

test('fix2549: a thenable whose then function carries a definitive field refuses backend-failed', async () => {
	const client = objectClient()
	const store = new ObjectStorageKeyValueStore(client)
	await store.set('a', '1')
	client.arm('getObject', 'error', 'unavailable', 'then-fn')
	await assert.rejects(store.get('a'), backendFailed)
})

for (const [field, value] of emptySpellings) {
	test(`fix2549 control: empty spelling ${field}=${JSON.stringify(value)} on the answer thenable stays lawful`, async () => {
		const client = objectClient()
		const store = new ObjectStorageKeyValueStore(client)
		client.arm('putObject', field, value)
		await store.set('a', '1')
		client.arm('getObject', field, value)
		assert.equal(await store.get('a'), '1')
	})
}
