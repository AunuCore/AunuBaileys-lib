// fix311-1821 — HB-627 addendum 38: noteTombstoneLoadFailure
// hits did not refresh the memo, so FIFO eviction re-seamed
// the same failure episode after 1000 other addresses.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

test('a repeatedly failing address seams once per episode', () => {
	let seams = 0
	const provider = new EngineSignalProvider(new InMemorySignalStore(), {
		operationTimeoutMs: 5000,
		onStoreFailure: () => {
			seams += 1
		}
	})
	provider.noteTombstoneLoadFailure('hot', new Error('down'))
	for (let i = 0; i < 999; i += 1) provider.noteTombstoneLoadFailure(`f${i}`, new Error('down'))
	provider.noteTombstoneLoadFailure('hot', new Error('down'))
	provider.noteTombstoneLoadFailure('new', new Error('down'))
	const before = seams
	provider.noteTombstoneLoadFailure('hot', new Error('down'))
	assert.equal(seams, before, 'hot address does not re-seam')
	assert.equal(provider.tombstoneLoadFailuresNoted.has('f0'), false, 'coldest filler is the victim')
})
