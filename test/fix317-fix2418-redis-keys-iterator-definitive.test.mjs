// fix2418 (HB-1015 addendum 141): lawful Redis keys or
// SCAN batches whose iterator method, iterator, next
// function or step carried a definitive field still
// became the enumeration. The KEYS and SCAN walks in
// list and listForTrim now refuse corrupt-record. Fully
// offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { RedisKeyValueStore } from '../dist/esm/store/auth-state.js'

const withCarrier = (items, carrier, field = 'error', value = 'keys refused') => {
	const answer = [...items]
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

	answer[Symbol.iterator] = method
	return answer
}

const redisWith = (overrides) =>
	new RedisKeyValueStore(
		{
			get: async () => null,
			set: async () => 'OK',
			del: async () => 1,
			keys: async () => ['auth:p1'],
			...overrides
		},
		'auth:'
	)

const corrupt = (err) => err && err.code === 'auth-state/corrupt-record'

for (const carrier of ['method', 'iterator', 'next', 'step']) {
	test(`fix2418: Redis KEYS with a definitive ${carrier} refuse list`, async () => {
		await assert.rejects(redisWith({ keys: async () => withCarrier(['auth:p1'], carrier) }).list(''), corrupt)
	})
}

test('fix2418: Redis SCAN batches with a definitive iterator or step refuse list and trim-list', async () => {
	const scanIterator = redisWith({ scan: async () => ['0', withCarrier(['auth:p1'], 'iterator')] })
	await assert.rejects(scanIterator.list(''), corrupt)
	await assert.rejects(scanIterator.listForTrim('', () => true), corrupt)
	const scanStep = redisWith({ scan: async () => ['0', withCarrier(['auth:p1'], 'step', 'errors', [{ message: 'failed' }])] })
	await assert.rejects(scanStep.list(''), corrupt)
	await assert.rejects(scanStep.listForTrim('', () => true), corrupt)
})

test('fix2418: Redis KEYS with a definitive iterator or step refuse trim-list', async () => {
	await assert.rejects(redisWith({ keys: async () => withCarrier(['auth:p1'], 'next', 'acknowledged', false) }).listForTrim('', () => true), corrupt)
	await assert.rejects(redisWith({ keys: async () => withCarrier(['auth:p1'], 'step') }).listForTrim('', () => true), corrupt)
})

test('fix2418 control: lawful Redis KEYS and SCAN answers still list and trim-list', async () => {
	assert.deepEqual(await redisWith({}).list(''), ['p1'])
	const scan = redisWith({ scan: async () => ['0', ['auth:p1']] })
	assert.deepEqual(await scan.list(''), ['p1'])
	const trim = await scan.listForTrim('', () => true)
	assert.deepEqual(trim.keys, ['p1'])
})

test('fix2418 control: an empty definitive spelling on the keys iterator stays lawful', async () => {
	assert.deepEqual(await redisWith({ keys: async () => withCarrier(['auth:p1'], 'iterator', 'error', 0) }).list(''), ['p1'])
})

test('fix2418 contrast: error-only keys already refused corrupt-record', async () => {
	await assert.rejects(redisWith({ keys: async () => ({ error: 'keys refused' }) }).list(''), corrupt)
	await assert.rejects(redisWith({ keys: async () => Object.assign(['auth:p1'], { error: 'keys refused' }) }).list(''), corrupt)
})
