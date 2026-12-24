// fix2476 (HB-1015 addendum 147): a lawful SQL client
// execute/query answer Promise carrying a definitive
// field on the Promise object itself still wrote and
// returned the stored value. The callBackend funnel
// the SQL store rides now judges the answer carrier.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { SqlKeyValueStore } from '../dist/esm/store/auth-state.js'

const definitiveFields = [
	['error', 'sql unavailable'],
	['errors', [{ message: 'sql unavailable' }]],
	['acknowledged', false]
]

const sqlClient = () => {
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
		execute(sql, params) {
			if (sql.startsWith('INSERT')) {
				rows.set(params[0], params[1])
			}
			if (sql.startsWith('DELETE')) {
				rows.delete(params[0])
			}
			return answer('execute', { changes: 1 })
		},
		query(sql, params) {
			const found = sql.includes('WHERE k =')
				? rows.has(params[0])
					? [{ k: params[0], v: rows.get(params[0]) }]
					: []
				: [...rows.entries()].map(([k, v]) => ({ k, v }))
			return answer('query', found)
		}
	}
}

const backendFailed = (err) => err && err.code === 'auth-state/backend-failed'

for (const [field, value] of definitiveFields) {
	test(`fix2476: SQL execute answer Promise with a definitive ${field} field refuses backend-failed`, async () => {
		const client = sqlClient()
		const store = new SqlKeyValueStore(client, 'sqlite')
		await store.set('a', '1')
		client.arm('execute', field, value)
		await assert.rejects(store.set('b', '2'), backendFailed)
		await assert.rejects(store.delete('a'), backendFailed)
	})

	test(`fix2476: SQL query answer Promise with a definitive ${field} field refuses backend-failed`, async () => {
		const client = sqlClient()
		const store = new SqlKeyValueStore(client, 'sqlite')
		await store.set('a', '1')
		client.arm('query', field, value)
		await assert.rejects(store.get('a'), backendFailed)
		await assert.rejects(store.list(''), backendFailed)
	})
}

test('fix2476 control: lawful SQL answers still write and read back', async () => {
	const client = sqlClient()
	const store = new SqlKeyValueStore(client, 'sqlite')
	await store.set('a', '1')
	assert.equal(await store.get('a'), '1')
	assert.deepEqual(await store.list(''), ['a'])
	await store.delete('a')
	assert.equal(await store.get('a'), undefined)
})

test('fix2476 contrast: an error-only query answer keeps corrupt-record', async () => {
	const client = sqlClient()
	client.query = () => Promise.resolve({ error: 'sql unavailable' })
	const store = new SqlKeyValueStore(client, 'sqlite')
	await assert.rejects(store.get('a'), (err) => err && err.code === 'auth-state/corrupt-record')
})
