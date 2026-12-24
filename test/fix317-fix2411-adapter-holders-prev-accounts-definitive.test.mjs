// fix2411 (HB-625 addendum 45): a lawful holders snapshot
// whose previousHolders or holderAccounts array carried a
// definitive field must refuse auth-state/invalid-record
// at the adapter save boundary instead of persisting as
// the departure baseline. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { makeAuthStateFromStore, MemoryAuthKeyValueStore } from '../dist/esm/store/auth-state.js'

const GROUP = '120363001@g.us'
const HOLDER = '628111000001.0'
const ACCOUNT = '628111000001'

const adapterStore = () => makeAuthStateFromStore(new MemoryAuthKeyValueStore()).signalStore

const lawfulSnapshot = () => ({
	keyId: 1,
	holders: [HOLDER],
	previousHolders: ['628222000002.0'],
	holderAccounts: [ACCOUNT]
})

const withField = (value, field, fieldValue) => {
	const copy = [...value]
	copy[field] = fieldValue
	return copy
}

const treatments = [
	['previousHolders array (error)', (snapshot) => ({ ...snapshot, previousHolders: withField(snapshot.previousHolders, 'error', 'store unavailable') })],
	['previousHolders array (acknowledged)', (snapshot) => ({ ...snapshot, previousHolders: withField(snapshot.previousHolders, 'acknowledged', false) })],
	['holderAccounts array (errors)', (snapshot) => ({ ...snapshot, holderAccounts: withField(snapshot.holderAccounts, 'errors', [{ message: 'failed' }]) })],
	['holderAccounts array (error)', (snapshot) => ({ ...snapshot, holderAccounts: withField(snapshot.holderAccounts, 'error', 'store unavailable') })]
]

for (const [label, mutate] of treatments) {
	test(`fix2411: adapter saveGroupSenderKeyHolders with definitive ${label} refuses invalid-record`, async () => {
		const store = adapterStore()
		await assert.rejects(store.saveGroupSenderKeyHolders(GROUP, mutate(lawfulSnapshot())), (err) => err.code === 'auth-state/invalid-record')
		assert.equal(await store.loadGroupSenderKeyHolders(GROUP), undefined)
	})
}

test('fix2411 control: a plain lawful snapshot still saves and reads back', async () => {
	const store = adapterStore()
	await store.saveGroupSenderKeyHolders(GROUP, lawfulSnapshot())
	const loaded = await store.loadGroupSenderKeyHolders(GROUP)
	assert.deepEqual(loaded.previousHolders, ['628222000002.0'])
	assert.deepEqual(loaded.holderAccounts, [ACCOUNT])
})

test('fix2411 control: empty definitive spellings on both arrays stay lawful', async () => {
	const store = adapterStore()
	const snapshot = lawfulSnapshot()
	snapshot.previousHolders = withField(snapshot.previousHolders, 'error', 0)
	snapshot.holderAccounts = withField(snapshot.holderAccounts, 'errors', [])
	await store.saveGroupSenderKeyHolders(GROUP, snapshot)
	assert.ok(await store.loadGroupSenderKeyHolders(GROUP))
})

test('fix2411 contrast: error-only nested arrays keep invalid-record', async () => {
	const store = adapterStore()
	await assert.rejects(
		store.saveGroupSenderKeyHolders(GROUP, { ...lawfulSnapshot(), previousHolders: { error: 'store unavailable' } }),
		(err) => err.code === 'auth-state/invalid-record'
	)
})
