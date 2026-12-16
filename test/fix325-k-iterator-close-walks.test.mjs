// fix325-k-iterator-close-walks.test.mjs — Batch 3.0.25
// group K, item 182 (HB-1004 addendum 298): the manual
// iterator walks (snapshotBackendKeys, the clearAll sweep,
// the SQL get/list walks, the Mongo list walk, the Redis
// SCAN batch walk, and the migration skipped-key walk)
// left early without iterator.return(), so a host
// generator's finally cleanup never ran. Every walk now
// closes its iterator on abrupt exit (IteratorClose),
// guarded so a throwing return() never replaces the
// walk's structured verdict. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { applyMigration, convertLegacyAuthState } from '../dist/esm/migration/index.js'
import { MemoryCredsStore } from '../dist/esm/kernel/session/index.js'
import { InMemorySignalStore } from '../dist/esm/signal/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { makeAuthStateFromStore, useMongoAuthState, useRedisAuthState, useSqliteAuthState } from '../dist/esm/store/auth-state.js'

const FIXTURE_DIR = fileURLToPath(new URL('./fixtures/migration/legacy-auth/', import.meta.url))

/**
 * An array whose iterator is a generator tracking whether
 * it ran to exhaustion or was closed early: `closed`
 * flips in the generator's finally (return() or natural
 * completion), `exhausted` only on natural completion.
 */
const trackedArray = (items, state) => {
	const arr = [...items]
	arr[Symbol.iterator] = function* () {
		try {
			for (const item of items) {
				yield item
			}

			state.exhausted = true
		} finally {
			state.closed = true
		}
	}

	return arr
}

/** An array whose iterator yields scripted steps and spies on return(). */
const scriptedArray = (steps, state) => {
	const arr = [1]
	arr[Symbol.iterator] = () => {
		let index = 0
		return {
			next: () => steps[index++] ?? { done: true, value: undefined },
			return: () => {
				state.returned = true
				return { done: true, value: undefined }
			}
		}
	}

	return arr
}

const assertClosedEarly = (state) => {
	assert.equal(state.closed, true, 'the iterator must be closed')
	assert.equal(state.exhausted, undefined, 'the walk must not have run to exhaustion')
}

test('snapshotBackendKeys walk closes its iterator on a corrupt entry', async () => {
	const state = {}
	const client = {
		get: async () => null,
		set: async () => {},
		del: async () => {},
		keys: async () => trackedArray(['auth:creds', 42, 'auth:later'], state)
	}
	const auth = useRedisAuthState(client)
	await assert.rejects(() => auth.store.list(''), (error) => error.code === 'auth-state/corrupt-record')
	assertClosedEarly(state)
})

test('control: a clean key list walks to exhaustion without an early close verdict change', async () => {
	const state = {}
	const client = {
		get: async () => null,
		set: async () => {},
		del: async () => {},
		keys: async () => trackedArray(['auth:creds', 'auth:session'], state)
	}
	const auth = useRedisAuthState(client)
	assert.deepEqual(await auth.store.list(''), ['creds', 'session'])
	assert.equal(state.exhausted, true)
})

test('clearAll sweep closes its iterator when the listing step is malformed', async () => {
	const state = {}
	const store = {
		get: async () => undefined,
		set: async () => {},
		delete: async () => {},
		list: async () => scriptedArray([{ done: false, value: 'creds' }, { done: 1, value: 'session' }], state)
	}
	const auth = makeAuthStateFromStore(store)
	await assert.rejects(() => auth.clearAll(), (error) => error.code === 'auth-state/corrupt-record')
	assert.equal(state.returned, true)
})

test('SQL get walk closes its iterator when a second row appears', async () => {
	const state = {}
	const client = {
		execute: async () => {},
		query: async () => trackedArray([{ k: 'creds', v: 'one' }, { k: 'creds', v: 'two' }, { k: 'creds', v: 'three' }], state)
	}
	const auth = useSqliteAuthState(client)
	await assert.rejects(() => auth.store.get('creds'), (error) => error.code === 'auth-state/corrupt-record')
	assertClosedEarly(state)
})

test('SQL list walk closes its iterator on a malformed step', async () => {
	const state = {}
	const client = {
		execute: async () => {},
		query: async () => scriptedArray([{ done: false, value: { k: 'creds' } }, { done: 1, value: { k: 'session' } }], state)
	}
	const auth = useSqliteAuthState(client)
	await assert.rejects(() => auth.store.list(''), (error) => error.code === 'auth-state/corrupt-record')
	assert.equal(state.returned, true)
})

test('Mongo list walk closes its iterator on a malformed step', async () => {
	const state = {}
	const collection = {
		findOne: async () => null,
		updateOne: async () => {},
		deleteOne: async () => {},
		find: () => ({ toArray: async () => scriptedArray([{ done: false, value: { _id: 'creds' } }, { done: 1, value: { _id: 'session' } }], state) })
	}
	const auth = useMongoAuthState(collection)
	await assert.rejects(() => auth.store.list(''), (error) => error.code === 'auth-state/corrupt-record')
	assert.equal(state.returned, true)
})

test('Redis SCAN batch walk closes its iterator on a corrupt entry', async () => {
	const state = {}
	const client = {
		get: async () => null,
		set: async () => {},
		del: async () => {},
		keys: async () => [],
		scan: async () => ['0', trackedArray(['auth:creds', 42, 'auth:later'], state)]
	}
	const auth = useRedisAuthState(client)
	await assert.rejects(() => auth.store.list(''), (error) => error.code === 'auth-state/corrupt-record')
	assertClosedEarly(state)
})

test('a throwing iterator.return() never replaces the walk verdict', async () => {
	const arr = [1]
	arr[Symbol.iterator] = () => {
		let index = 0
		return {
			next: () => (index++ === 0 ? { done: false, value: 42 } : { done: true, value: undefined }),
			return: () => {
				throw new Error('cleanup boom')
			}
		}
	}

	const client = {
		get: async () => null,
		set: async () => {},
		del: async () => {},
		keys: async () => arr
	}
	const auth = useRedisAuthState(client)
	await assert.rejects(() => auth.store.list(''), (error) => error.code === 'auth-state/corrupt-record')
})

test('migration skipped-key walk closes its iterator at the cap', async () => {
	const result = await convertLegacyAuthState(FIXTURE_DIR)
	const state = {}
	const entries = Array.from({ length: 205 }, (_, i) => ({ iteration: i, messageKey: Buffer.alloc(32, 1) }))
	// Length claims 1 (passes the length gate); the iterator yields past the cap.
	const lying = trackedArray(entries, state)
	lying.length = 1
	result.senderKeys[0].state.skippedMessageKeys = lying
	await assert.rejects(
		() => applyMigration(result, { credsStore: new MemoryCredsStore(), signalStore: new InMemorySignalStore(), identityMap: new IdentityMap() }),
		(error) => error.code === 'migration/bad-result'
	)
	assertClosedEarly(state)
})
