// fix311-1820 — HB-1046 addendum 11: retiredSenderKeyIdsFor
// hits refreshed neither the cache map nor the hydrated set.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

test('a hot retired list survives the next retirement eviction', async () => {
	const store = new InMemorySignalStore()
	store.loadRetiredSenderKeyIds = undefined
	store.saveRetiredSenderKeyIds = undefined
	const provider = new EngineSignalProvider(store, { operationTimeoutMs: 5000 })
	provider.retiredSenderKeyIds.set('hot', [7])
	provider.retiredHydrated.add('hot')
	for (let i = 0; i < 999; i += 1) {
		provider.retiredSenderKeyIds.set(`f${i}`, [i])
		provider.retiredHydrated.add(`f${i}`)
	}
	for (let i = 0; i < 5; i += 1) {
		assert.deepEqual(await provider.retiredSenderKeyIdsFor('hot'), [7])
	}
	await provider.noteRetiredSenderKeyId('new', 9)
	assert.deepEqual(await provider.retiredSenderKeyIdsFor('hot'), [7], 'hot list survives')
	assert.equal(provider.retiredHydrated.has('hot'), true)
	assert.equal(provider.retiredSenderKeyIds.has('f0'), false, 'coldest filler is the victim')
})
