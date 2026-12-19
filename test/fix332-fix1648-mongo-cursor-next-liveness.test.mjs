// fix332-fix1648-mongo-cursor-next-liveness —
// HB-1004 addendum 389 (batch 3.0.32 item 80): the
// Mongo cursor `next` slot was judged by typeof
// alone at both strategy selections (list and
// listForTrim) — a revoked `next` took the cursor
// path, failed the whole enumeration backend-failed
// on its first call, and never reached the healthy
// toArray fallback on the same cursor (in listForTrim
// the trim never ran at all). Both selections now
// judge liveness: a dead `next` takes the toArray
// walk.

import assert from 'node:assert/strict'
import test from 'node:test'

import { MongoKeyValueStore } from '../dist/esm/store/auth-state.js'

const revokedFn = () => {
	const { proxy, revoke } = Proxy.revocable(() => {}, {})
	revoke()
	return proxy
}

const baseCollection = (find) => ({
	findOne: async () => null,
	updateOne: async () => ({ acknowledged: true, matchedCount: 1, modifiedCount: 1, upsertedCount: 0 }),
	deleteOne: async () => ({ acknowledged: true, deletedCount: 1 }),
	find
})

test('control: a cursor without next enumerates through toArray', async () => {
	const store = new MongoKeyValueStore(
		baseCollection(() => ({ toArray: async () => [{ _id: 'creds' }, { _id: 'identity' }] })),
		1000
	)
	assert.deepEqual(await store.list(''), ['creds', 'identity'])
})

test('control: a live next enumerates through the cursor', async () => {
	const docs = [{ _id: 'creds' }, { _id: 'identity' }]
	let index = 0
	const store = new MongoKeyValueStore(
		baseCollection(() => ({
			next: async () => (index < docs.length ? docs[index++] : null),
			toArray: async () => {
				throw new Error('toArray must not run')
			}
		})),
		1000
	)
	assert.deepEqual(await store.list(''), ['creds', 'identity'])
})

test('a revoked next falls back to the healthy toArray in list', async () => {
	let toArrayCalls = 0
	const store = new MongoKeyValueStore(
		baseCollection(() => ({
			next: revokedFn(),
			toArray: async () => {
				toArrayCalls += 1
				return [{ _id: 'creds' }, { _id: 'identity' }]
			}
		})),
		1000
	)
	assert.deepEqual(await store.list(''), ['creds', 'identity'])
	assert.equal(toArrayCalls, 1)
})

test('a revoked next falls back to the healthy toArray in listForTrim', async () => {
	let toArrayCalls = 0
	const store = new MongoKeyValueStore(
		baseCollection(() => ({
			next: revokedFn(),
			toArray: async () => {
				toArrayCalls += 1
				return [{ _id: 'creds' }, { _id: 'identity' }]
			}
		})),
		1000
	)
	const listing = await store.listForTrim('', () => true)
	assert.deepEqual(listing.keys, ['creds', 'identity'])
	assert.equal(toArrayCalls, 1)
})
