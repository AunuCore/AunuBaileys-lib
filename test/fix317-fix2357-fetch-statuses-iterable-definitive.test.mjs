// fix2357 (HB-818 addendum 4): a lawful non-array
// iterable batch (a Set) carrying a definitive field
// still saved its posts through fetchStatuses;
// fix2194 judged only the batch array. Any definitive
// iterable now reads as an empty batch. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { makeStatusStore } from '../dist/esm/services/status-store.js'

const post = (overrides = {}) => ({
	chatId: 'status@broadcast',
	id: 's1',
	from: '628111@s.whatsapp.net',
	timestamp: 1700000000000,
	content: { conversation: 'hello' },
	...overrides
})

const definitiveFields = [
	['error', 'fetch refused'],
	['errors', [{ message: 'fetch refused' }]],
	['acknowledged', false]
]

for (const [field, value] of definitiveFields) {
	test(`fix2357: a Set batch with a definitive ${field} field saves nothing`, () => {
		const batch = new Set([post()])
		batch[field] = value
		const store = makeStatusStore()
		assert.deepEqual(store.fetchStatuses(batch), [])
		assert.equal(store.size, 0)
	})
}

test('fix2357: a custom iterable batch with a definitive field saves nothing', () => {
	const batch = {
		error: 'fetch refused',
		[Symbol.iterator]: function* () {
			yield post()
		}
	}
	const store = makeStatusStore()
	assert.deepEqual(store.fetchStatuses(batch), [])
	assert.equal(store.size, 0)
})

test('fix2357: a generator batch with a definitive field saves nothing and is not consumed', () => {
	const batch = (function* () {
		yield post()
	})()
	batch.acknowledged = false
	const store = makeStatusStore()
	assert.deepEqual(store.fetchStatuses(batch), [])
	assert.equal(store.size, 0)
	assert.equal(batch.next().done, false)
})

test('fix2357 control: lawful array and Set batches still save', () => {
	const arrayStore = makeStatusStore()
	assert.equal(arrayStore.fetchStatuses([post()]).length, 1)
	assert.equal(arrayStore.size, 1)
	const setStore = makeStatusStore()
	assert.equal(setStore.fetchStatuses(new Set([post()])).length, 1)
	assert.equal(setStore.size, 1)
})

test('fix2357 control: an empty definitive spelling on a Set batch stays lawful', () => {
	const batch = new Set([post()])
	batch.error = 0
	const store = makeStatusStore()
	assert.equal(store.fetchStatuses(batch).length, 1)
	assert.equal(store.size, 1)
})

test('fix2357 contrast: an error-only batch already saved nothing', () => {
	const store = makeStatusStore()
	assert.deepEqual(store.fetchStatuses([{ error: 'fetch refused' }]), [])
	assert.equal(store.size, 0)
	const bareStore = makeStatusStore()
	assert.deepEqual(bareStore.fetchStatuses({ error: 'fetch refused' }), [])
	assert.equal(bareStore.size, 0)
})
