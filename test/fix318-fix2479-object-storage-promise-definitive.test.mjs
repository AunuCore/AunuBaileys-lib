// fix2479 (HB-1015 addendum 150): a lawful object
// storage client getObject/putObject/deleteObject/
// listObjects answer Promise carrying a definitive
// field on the Promise object itself still stored,
// read, and enumerated. The callBackend funnel the
// object store rides now judges the answer carrier.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { ObjectStorageKeyValueStore } from '../dist/esm/store/auth-state.js'

const definitiveFields = [
	['error', 'object storage unavailable'],
	['errors', [{ message: 'object storage unavailable' }]],
	['acknowledged', false]
]

const objectClient = () => {
	const rows = new Map()
	const armed = new Map()
	const answer = (method, value) => {
		const extra = armed.get(method)
		if (extra === undefined) {
			return Promise.resolve(value)
		}
		const carrier = Promise.resolve(value)
		carrier[extra[0]] = extra[1]
		return carrier
	}
	return {
		rows,
		arm(method, field, value) {
			armed.set(method, [field, value])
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
	test(`fix2479: putObject answer Promise with a definitive ${field} field refuses backend-failed`, async () => {
		const client = objectClient()
		client.arm('putObject', field, value)
		const store = new ObjectStorageKeyValueStore(client)
		await assert.rejects(store.set('a', '1'), backendFailed)
	})

	test(`fix2479: getObject answer Promise with a definitive ${field} field refuses backend-failed`, async () => {
		const client = objectClient()
		const store = new ObjectStorageKeyValueStore(client)
		await store.set('a', '1')
		client.arm('getObject', field, value)
		await assert.rejects(store.get('a'), backendFailed)
	})

	test(`fix2479: deleteObject answer Promise with a definitive ${field} field refuses backend-failed`, async () => {
		const client = objectClient()
		const store = new ObjectStorageKeyValueStore(client)
		await store.set('a', '1')
		client.arm('deleteObject', field, value)
		await assert.rejects(store.delete('a'), backendFailed)
	})

	test(`fix2479: listObjects answer Promise with a definitive ${field} field refuses backend-failed`, async () => {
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
