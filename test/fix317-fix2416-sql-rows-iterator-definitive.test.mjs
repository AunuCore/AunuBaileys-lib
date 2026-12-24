// fix2416 (HB-1015 addendum 139): lawful SQL rows whose
// iterator method, iterator, next function or step
// carried a definitive field were still returned as
// stored facts. The get, list and listForTrim walks now
// refuse corrupt-record. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { SqlKeyValueStore } from '../dist/esm/store/auth-state.js'

const withCarrier = (items, carrier, field = 'error', value = 'query refused') => {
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

const sqlWithRows = (rows) => new SqlKeyValueStore({ execute: async () => undefined, query: async () => rows }, 'sqlite')

const corrupt = (err) => err && err.code === 'auth-state/corrupt-record'

for (const carrier of ['method', 'iterator', 'next', 'step']) {
	test(`fix2416: SQL get rows with a definitive ${carrier} refuse corrupt-record`, async () => {
		await assert.rejects(sqlWithRows(withCarrier([{ k: 'k1', v: 'v2' }], carrier)).get('k1'), corrupt)
	})
}

test('fix2416: SQL list and listForTrim rows with a definitive iterator or step refuse', async () => {
	await assert.rejects(sqlWithRows(withCarrier([{ k: 'a' }, { k: 'b' }], 'iterator')).list(''), corrupt)
	await assert.rejects(sqlWithRows(withCarrier([{ k: 'a' }, { k: 'b' }], 'step', 'errors', [{ message: 'failed' }])).list(''), corrupt)
	await assert.rejects(sqlWithRows(withCarrier([{ k: 'a' }], 'next', 'acknowledged', false)).listForTrim('', () => true), corrupt)
	await assert.rejects(sqlWithRows(withCarrier([{ k: 'a' }], 'step')).listForTrim('', () => true), corrupt)
})

test('fix2416 control: lawful SQL rows still get, list and trim-list', async () => {
	assert.equal(await sqlWithRows([{ k: 'k1', v: 'v2' }]).get('k1'), 'v2')
	assert.deepEqual(await sqlWithRows([{ k: 'a' }, { k: 'b' }]).list(''), ['a', 'b'])
	const trim = await sqlWithRows([{ k: 'a' }]).listForTrim('', () => true)
	assert.deepEqual(trim.keys, ['a'])
	assert.equal(trim.acceptedTotal, 1)
})

test('fix2416 control: an empty definitive spelling on the rows iterator stays lawful', async () => {
	assert.equal(await sqlWithRows(withCarrier([{ k: 'k1', v: 'v2' }], 'iterator', 'error', '')).get('k1'), 'v2')
})

test('fix2416 contrast: error-only rows already refused corrupt-record', async () => {
	await assert.rejects(sqlWithRows({ error: 'query refused' }).get('k1'), corrupt)
	await assert.rejects(sqlWithRows(Object.assign([{ k: 'k1', v: 'v2' }], { error: 'query refused' })).get('k1'), corrupt)
})
