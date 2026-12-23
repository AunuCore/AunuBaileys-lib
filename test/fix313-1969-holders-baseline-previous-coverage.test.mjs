// fix1969 (HB-1044 addendum 20): the holderAccounts coherence
// check covered only current holders — a previous holder whose
// account was absent from the baseline was accepted at both the
// provider and the memory-store boundary, blinding departure
// detection for that account. Both now refuse it. Offline.
import assert from 'node:assert/strict'
import test from 'node:test'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const GROUP = '120363123456789@g.us'
const uncovered = { keyId: 7, holders: ['628111.0'], previousHolders: ['628222.0'], holderAccounts: ['628111'] }
const covered = { keyId: 7, holders: ['628111.0'], previousHolders: ['628222.0'], holderAccounts: ['628111', '628222'] }

test('fix1969: the provider refuses a previous holder outside the baseline', async () => {
	const provider = new EngineSignalProvider(new InMemorySignalStore())
	await assert.rejects(provider.saveGroupSenderKeyHolders(GROUP, uncovered), (err) => err.code === 'signal/invalid-argument')
})

test('fix1969: the memory store refuses a previous holder outside the baseline', async () => {
	const store = new InMemorySignalStore()
	await assert.rejects(store.saveGroupSenderKeyHolders(GROUP, uncovered), (err) => err.code === 'signal/invalid-record')
})

test('fix1969 control: a covered previous holder is accepted at both boundaries', async () => {
	const store = new InMemorySignalStore()
	const provider = new EngineSignalProvider(store)
	await provider.saveGroupSenderKeyHolders(GROUP, covered)
	const loaded = await new EngineSignalProvider(store).loadGroupSenderKeyHolders(GROUP)
	assert.deepEqual(loaded.previousHolders, ['628222.0'])
	await store.saveGroupSenderKeyHolders(GROUP, covered)
})

test('fix1969 control: no baseline at all stays accepted (legacy snapshot)', async () => {
	const store = new InMemorySignalStore()
	await store.saveGroupSenderKeyHolders(GROUP, { keyId: 7, holders: ['628111.0'], previousHolders: ['628222.0'] })
	const provider = new EngineSignalProvider(new InMemorySignalStore())
	await provider.saveGroupSenderKeyHolders(GROUP, { keyId: 7, holders: ['628111.0'], previousHolders: ['628222.0'] })
})
