// fix2388 (HB-625 addendum 43): a lawful holders baseline
// whose previousHolders or holderAccounts array, and a
// lawful prune tombstone whose evictedRanges array or entry,
// carried a definitive field must refuse
// signal/invalid-record at the memory store save boundary.
// The holder arms were already judged by the shared list
// guard; the ranges entry was not judged by name (and saved
// cleanly when its field was non-enumerable). Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const signing = await new EngineSignalProvider().identityKeyPair()
const GROUP = '120363001@g.us'
const HOLDER = '628111000001.0'
const ACCOUNT = '628111000001'
const CHAIN = Buffer.from(signing.publicKey).toString('base64')

const lawfulSnapshot = () => ({
	keyId: 1,
	holders: [HOLDER],
	previousHolders: [HOLDER],
	holderAccounts: [ACCOUNT]
})

const lawfulTombstone = () => ({
	chainId: CHAIN,
	evictedThrough: 1,
	wholeChain: false,
	evictedRanges: [{ from: 0, through: 1 }]
})

const isDefinitiveRefusal = (err) => err.code === 'signal/invalid-record' && /definitive refusal/.test(err.message)

test('fix2388: definitive previousHolders or holderAccounts arrays refuse the save', async () => {
	const previous = lawfulSnapshot()
	previous.previousHolders = [HOLDER]
	previous.previousHolders.error = 'store unavailable'
	const store = new InMemorySignalStore()
	await assert.rejects(store.saveGroupSenderKeyHolders(GROUP, previous), isDefinitiveRefusal)
	assert.equal(await store.loadGroupSenderKeyHolders(GROUP), undefined)
	const accounts = lawfulSnapshot()
	accounts.holderAccounts = [ACCOUNT]
	accounts.holderAccounts.acknowledged = false
	await assert.rejects(store.saveGroupSenderKeyHolders(GROUP, accounts), isDefinitiveRefusal)
	assert.equal(await store.loadGroupSenderKeyHolders(GROUP), undefined)
})

test('fix2388: a definitive evictedRanges array or entry refuses the tombstone save', async () => {
	const store = new InMemorySignalStore()
	const arrayTombstone = lawfulTombstone()
	arrayTombstone.evictedRanges.errors = [{ message: 'store unavailable' }]
	await assert.rejects(store.saveSessionPruneTombstones('628111.0', [arrayTombstone]), isDefinitiveRefusal)
	const entryTombstone = lawfulTombstone()
	entryTombstone.evictedRanges = [{ from: 0, through: 1, error: 'store unavailable' }]
	await assert.rejects(store.saveSessionPruneTombstones('628111.0', [entryTombstone]), isDefinitiveRefusal)
	const hiddenTombstone = lawfulTombstone()
	const entry = { from: 0, through: 1 }
	Object.defineProperty(entry, 'acknowledged', { value: false, enumerable: false })
	hiddenTombstone.evictedRanges = [entry]
	await assert.rejects(store.saveSessionPruneTombstones('628111.0', [hiddenTombstone]), isDefinitiveRefusal)
	assert.equal(await store.loadSessionPruneTombstones('628111.0'), undefined)
})

test('fix2388 control: plain lawful holders and tombstones still save and read back', async () => {
	const store = new InMemorySignalStore()
	await store.saveGroupSenderKeyHolders(GROUP, lawfulSnapshot())
	assert.deepEqual((await store.loadGroupSenderKeyHolders(GROUP)).previousHolders, [HOLDER])
	await store.saveSessionPruneTombstones('628111.0', [lawfulTombstone()])
	assert.deepEqual((await store.loadSessionPruneTombstones('628111.0'))[0].evictedRanges, [{ from: 0, through: 1 }])
})

test('fix2388 control: empty definitive fields on the nested arms stay lawful', async () => {
	const store = new InMemorySignalStore()
	const snapshot = lawfulSnapshot()
	snapshot.previousHolders.error = ''
	snapshot.holderAccounts.errors = []
	await store.saveGroupSenderKeyHolders(GROUP, snapshot)
	const tombstone = lawfulTombstone()
	tombstone.evictedRanges.acknowledged = true
	await store.saveSessionPruneTombstones('628111.0', [tombstone])
	assert.ok(await store.loadSessionPruneTombstones('628111.0'))
})

test('fix2388 contrast: error-only nested arms keep invalid-record', async () => {
	const store = new InMemorySignalStore()
	await assert.rejects(
		store.saveGroupSenderKeyHolders(GROUP, { ...lawfulSnapshot(), previousHolders: { error: 'store unavailable' } }),
		(err) => err.code === 'signal/invalid-record'
	)
	await assert.rejects(
		store.saveSessionPruneTombstones('628111.0', [{ ...lawfulTombstone(), evictedRanges: { error: 'store unavailable' } }]),
		(err) => err.code === 'signal/invalid-record'
	)
})
