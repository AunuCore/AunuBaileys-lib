// fix2546 (HB-1015 addendum 161): a lawful SQL client
// execute/query answer carried by a custom
// (non-Promise) thenable with a definitive field still wrote and
// returned the stored value. Adoption ran the thenable's then()
// synchronously, dropping the field before the
// post-adoption judgement; the funnel now judges
// the answer carrier before adoption.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { SqlKeyValueStore } from '../dist/esm/store/auth-state.js'

const definitiveFields = [
	['error', 'sql unavailable'],
	['errors', [{ message: 'sql unavailable' }]],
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

const sqlClient = () => {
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
	test(`fix2546: SQL execute answer thenable with a definitive ${field} field refuses backend-failed`, async () => {
		const client = sqlClient()
		const store = new SqlKeyValueStore(client, 'sqlite')
		await store.set('a', '1')
		client.arm('execute', field, value)
		await assert.rejects(store.set('b', '2'), backendFailed)
		await assert.rejects(store.delete('a'), backendFailed)
	})

	test(`fix2546: SQL query answer thenable with a definitive ${field} field refuses backend-failed`, async () => {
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

test('fix2546: a thenable fulfilling with a definitive Promise refuses backend-failed', async () => {
	const client = sqlClient()
	const store = new SqlKeyValueStore(client, 'sqlite')
	await store.set('a', '1')
	client.arm('query', 'error', 'unavailable', 'nested')
	await assert.rejects(store.get('a'), backendFailed)
})

test('fix2546: a thenable whose then function carries a definitive field refuses backend-failed', async () => {
	const client = sqlClient()
	const store = new SqlKeyValueStore(client, 'sqlite')
	await store.set('a', '1')
	client.arm('query', 'error', 'unavailable', 'then-fn')
	await assert.rejects(store.get('a'), backendFailed)
})

for (const [field, value] of emptySpellings) {
	test(`fix2546 control: empty spelling ${field}=${JSON.stringify(value)} on the answer thenable stays lawful`, async () => {
		const client = sqlClient()
		const store = new SqlKeyValueStore(client, 'sqlite')
		client.arm('execute', field, value)
		await store.set('a', '1')
		client.arm('query', field, value)
		assert.equal(await store.get('a'), '1')
	})
}
