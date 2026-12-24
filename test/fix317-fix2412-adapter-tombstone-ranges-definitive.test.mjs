// fix2412 (HB-627 addendum 44): a lawful session prune
// tombstone whose evictedRanges array carried a definitive
// field must refuse auth-state/invalid-record at the
// adapter save boundary instead of persisting. Fully
// offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider } from '../dist/esm/signal/index.js'
import { makeAuthStateFromStore, MemoryAuthKeyValueStore } from '../dist/esm/store/auth-state.js'

const signing = await new EngineSignalProvider().identityKeyPair()
const CHAIN = Buffer.from(signing.publicKey).toString('base64')
const ADDRESS = '628111.0'

const adapterStore = () => makeAuthStateFromStore(new MemoryAuthKeyValueStore()).signalStore

const lawfulTombstone = () => ({
	chainId: CHAIN,
	evictedThrough: 1,
	wholeChain: false,
	evictedRanges: [{ from: 0, through: 1 }]
})

const withField = (value, field, fieldValue) => {
	const copy = [...value]
	copy[field] = fieldValue
	return copy
}

for (const [field, value] of [
	['error', 'store unavailable'],
	['errors', [{ message: 'failed' }]],
	['acknowledged', false]
]) {
	test(`fix2412: adapter saveSessionPruneTombstones with definitive evictedRanges (${field}) refuses invalid-record`, async () => {
		const store = adapterStore()
		const tombstone = lawfulTombstone()
		tombstone.evictedRanges = withField(tombstone.evictedRanges, field, value)
		await assert.rejects(store.saveSessionPruneTombstones(ADDRESS, [tombstone]), (err) => err.code === 'auth-state/invalid-record')
		assert.equal(await store.loadSessionPruneTombstones(ADDRESS), undefined)
	})
}

test('fix2412 control: a plain lawful tombstone still saves and reads back', async () => {
	const store = adapterStore()
	await store.saveSessionPruneTombstones(ADDRESS, [lawfulTombstone()])
	const loaded = await store.loadSessionPruneTombstones(ADDRESS)
	assert.deepEqual(loaded[0].evictedRanges, [{ from: 0, through: 1 }])
})

test('fix2412 control: an empty definitive spelling on evictedRanges stays lawful', async () => {
	const store = adapterStore()
	const tombstone = lawfulTombstone()
	tombstone.evictedRanges = withField(tombstone.evictedRanges, 'error', '')
	await store.saveSessionPruneTombstones(ADDRESS, [tombstone])
	assert.ok(await store.loadSessionPruneTombstones(ADDRESS))
})

test('fix2412 contrast: an error-only evictedRanges keeps invalid-record', async () => {
	const store = adapterStore()
	await assert.rejects(
		store.saveSessionPruneTombstones(ADDRESS, [{ ...lawfulTombstone(), evictedRanges: { error: 'store unavailable' } }]),
		(err) => err.code === 'auth-state/invalid-record'
	)
})
