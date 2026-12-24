// fix2414 (HB-818 addendum 6): a lawful fetchStatuses
// iterable whose iterator method, iterator, next function
// or step carried a definitive field still saved its
// batch. Any definitive carrier now reads as an empty
// batch and saves nothing. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { makeStatusStore } from '../dist/esm/services/status-store.js'

const post = (id = 's1') => ({
	chatId: 'status@broadcast',
	id,
	from: '628111@s.whatsapp.net',
	timestamp: 1700000000000,
	content: { conversation: 'hello' }
})

const batchWithCarrier = (carrier, field = 'error', value = 'fetch refused', items = [post()]) => {
	const method = () => {
		let index = 0
		const next = () => {
			if (index >= items.length) {
				return { done: true, value: undefined }
			}

			const step = { done: false, value: items[index] }
			index += 1
			if (carrier === 'step' && index === 1) {
				step[field] = value
			}

			return step
		}
		if (carrier === 'next') {
			next[field] = value
		}

		const iterator = { next }
		if (carrier === 'iterator') {
			iterator[field] = value
		}

		return iterator
	}
	if (carrier === 'method') {
		method[field] = value
	}

	return { [Symbol.iterator]: method }
}

for (const carrier of ['method', 'iterator', 'next', 'step']) {
	test(`fix2414: a batch with a definitive ${carrier} saves nothing`, () => {
		const store = makeStatusStore()
		assert.deepEqual(store.fetchStatuses(batchWithCarrier(carrier)), [])
		assert.equal(store.size, 0)
	})
}

test('fix2414: errors and acknowledged spellings on the carriers save nothing', () => {
	for (const [carrier, field, value] of [
		['iterator', 'errors', [{ message: 'failed' }]],
		['next', 'acknowledged', false],
		['step', 'errors', [{ message: 'failed' }]]
	]) {
		const store = makeStatusStore()
		assert.deepEqual(store.fetchStatuses(batchWithCarrier(carrier, field, value)), [])
		assert.equal(store.size, 0)
	}
})

test('fix2414: a definitive step after a lawful post still saves nothing', () => {
	const items = [post('s1'), post('s2')]
	const batch = {
		[Symbol.iterator]: () => {
			let index = 0
			return {
				next: () => {
					if (index >= items.length) {
						return { done: true, value: undefined }
					}

					const step = { done: false, value: items[index] }
					index += 1
					if (index === 2) {
						step.error = 'fetch refused'
					}

					return step
				}
			}
		}
	}
	const store = makeStatusStore()
	assert.deepEqual(store.fetchStatuses(batch), [])
	assert.equal(store.size, 0)
})

test('fix2414 control: a lawful custom iterable batch still saves', () => {
	const store = makeStatusStore()
	assert.equal(store.fetchStatuses(batchWithCarrier('none')).length, 1)
	assert.equal(store.size, 1)
})

test('fix2414 control: an empty definitive spelling on the iterator stays lawful', () => {
	const store = makeStatusStore()
	assert.equal(store.fetchStatuses(batchWithCarrier('iterator', 'error', 0)).length, 1)
	assert.equal(store.size, 1)
})

test('fix2414 contrast: an error-only batch already saved nothing', () => {
	const store = makeStatusStore()
	assert.deepEqual(store.fetchStatuses({ error: 'fetch refused' }), [])
	assert.equal(store.size, 0)
})
