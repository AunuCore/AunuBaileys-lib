// fix2129 (HB-1015 addendum 113): a SCAN answer carrying a
// definitive record ({ error } / { acknowledged: false })
// beside cursor '0'/keys [] read as a lawful empty listing,
// so clearAll/trim concluded an empty namespace over a
// backend that had refused. Both SCAN walks now refuse
// corrupt-record. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { RedisKeyValueStore } from '../dist/esm/store/auth-state.js'

const redisWithScan = (answer) =>
	new RedisKeyValueStore(
		{
			get: async () => null,
			set: async () => 'OK',
			del: async () => 1,
			keys: async () => [],
			scan: async () => answer
		},
		'auth:'
	)

for (const [label, answer] of [
	['error-record', { cursor: '0', keys: [], error: 'scan refused' }],
	['acknowledged-false', { cursor: '0', keys: [], acknowledged: false }],
	['error beside keys', { cursor: '0', keys: ['auth:creds'], error: { code: 'down' } }]
]) {
	test(`fix2129: a SCAN ${label} answer refuses corrupt-record on both walks`, async () => {
		const redis = redisWithScan(answer)
		await assert.rejects(redis.list(''), (err) => err.code === 'auth-state/corrupt-record')
		await assert.rejects(redis.listForTrim('', () => true), (err) => err.code === 'auth-state/corrupt-record')
	})
}

test('fix2129: a throwing definitive-field getter refuses corrupt-record, not raw', async () => {
	const answer = { cursor: '0', keys: [] }
	Object.defineProperty(answer, 'error', {
		get() {
			throw new Error('getter boom')
		}
	})
	const redis = redisWithScan(answer)
	await assert.rejects(redis.list(''), (err) => err.code === 'auth-state/corrupt-record')
})

test('fix2129 control: object and array SCAN answers still list', async () => {
	const objectForm = redisWithScan({ cursor: '0', keys: ['auth:creds'] })
	assert.deepEqual(await objectForm.list(''), ['creds'])

	const arrayForm = redisWithScan(['0', ['auth:creds']])
	assert.deepEqual(await arrayForm.list(''), ['creds'])
	const trim = await arrayForm.listForTrim('', () => true)
	assert.deepEqual(trim.keys, ['creds'])
})
