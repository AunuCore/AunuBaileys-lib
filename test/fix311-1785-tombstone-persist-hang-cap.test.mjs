// fix311-1785 — HB-627 addendum 37: resetPeer's fire-and-
// forget tombstone persist let maps, hydrated marks and
// in-flight persists grow without bound behind a hung slot.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

test('hung tombstone persists stay bounded across many resets', async () => {
	const store = new InMemorySignalStore()
	store.loadSessionPruneTombstones = async () => undefined
	store.saveSessionPruneTombstones = () => new Promise(() => {})
	let seams = 0
	const provider = new EngineSignalProvider(store, {
		operationTimeoutMs: 5000,
		onStoreFailure: () => {
			seams += 1
		}
	})
	for (let i = 0; i < 1005; i += 1) {
		await provider.resetPeer(`628${1000000 + i}`)
	}
	assert.ok(provider.sessionPruneTombstones.size <= 1001, `maps bounded (${provider.sessionPruneTombstones.size})`)
	assert.ok(provider.tombstonesHydrated.size <= 1000, `hydrated bounded (${provider.tombstonesHydrated.size})`)
	assert.ok(provider.tombstonePersists.size <= 1000, `persists bounded (${provider.tombstonePersists.size})`)
	assert.ok(seams >= 1, 'skipped persists surface on the seam')
})
