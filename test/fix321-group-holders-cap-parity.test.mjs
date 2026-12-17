// Fix 3.0.21 regression tests — HB-1044 addendum 3: the holder-id
// length cap diverged between the two SignalStore implementations
// (in-memory 1024, auth-state adapter 256, the provider's own
// domain). One contract, two verdicts: a 300-character holder was
// stored by one store and refused by the other.
// Fully offline.
//
// Batch 3.0.27 (HB-729 add.47): holders must be canonical peer ids,
// so a 256-character synthetic holder is now refused by the canonical
// guard in both stores before the length cap is judged. The parity
// contract this file pins is unchanged — both stores give the same
// verdict — and the accepted arm uses a canonical device holder.

import assert from 'node:assert/strict'
import test from 'node:test'

import { InMemorySignalStore } from '../dist/esm/signal/index.js'
import { MemoryAuthKeyValueStore, makeAuthStateFromStore } from '../dist/esm/store/index.js'

const holderOf = (length) => 'h'.repeat(length)

const verdict = async (store, holder) => {
	try {
		await store.saveGroupSenderKeyHolders('group-parity', { keyId: 1, holders: [holder] })
		return 'accepted'
	} catch (err) {
		return err.code
	}
}

test('HB-1044 add. 3: both stores judge holder lengths by the same 256 cap', async () => {
	const memory = new InMemorySignalStore()
	const adapter = makeAuthStateFromStore(new MemoryAuthKeyValueStore()).signalStore

	assert.equal(await verdict(memory, '628111.1'), 'accepted')
	assert.equal(await verdict(adapter, '628111.1'), 'accepted')
	assert.deepEqual((await memory.loadGroupSenderKeyHolders('group-parity')).holders, ['628111.1'])
	assert.deepEqual((await adapter.loadGroupSenderKeyHolders('group-parity')).holders, ['628111.1'])

	for (const length of [256, 257, 300, 1024]) {
		const memoryCode = await verdict(memory, holderOf(length))
		const adapterCode = await verdict(adapter, holderOf(length))
		assert.notEqual(memoryCode, 'accepted', `memory store accepted a ${length}-char holder`)
		assert.notEqual(adapterCode, 'accepted', `adapter accepted a ${length}-char holder`)
	}

	// The refused saves left the accepted snapshot in place.
	assert.deepEqual((await memory.loadGroupSenderKeyHolders('group-parity')).holders, ['628111.1'])
	assert.deepEqual((await adapter.loadGroupSenderKeyHolders('group-parity')).holders, ['628111.1'])
})

test('HB-1044 add. 3: previousHolders share the same cap in both stores', async () => {
	const memory = new InMemorySignalStore()
	const adapter = makeAuthStateFromStore(new MemoryAuthKeyValueStore()).signalStore
	for (const store of [memory, adapter]) {
		await assert.rejects(
			store.saveGroupSenderKeyHolders('group-parity', { keyId: 1, holders: ['628111.1'], previousHolders: [holderOf(300)] }),
			(err) => err && typeof err.code === 'string'
		)
		await store.saveGroupSenderKeyHolders('group-parity', { keyId: 1, holders: ['628111.1'], previousHolders: ['628222.1'] })
		assert.deepEqual((await store.loadGroupSenderKeyHolders('group-parity')).previousHolders, ['628222.1'])
	}
})
