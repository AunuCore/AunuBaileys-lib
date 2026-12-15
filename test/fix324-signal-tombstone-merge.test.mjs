// fix324-signal-tombstone-merge.test.mjs — Batch 3.0.24
// regression tests (group E, signal):
// - HB-627 add. 12: the in-memory store deduped prune
//   tombstones first-wins, discarding a duplicate's higher
//   evictedThrough watermark and wholeChain flag that the
//   provider's own merge preserves (max/OR). A pruned
//   message then classified as replayed instead of
//   corrupt-skipped-key after a restart. The store boundary
//   now merges duplicates the same way.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { InMemorySignalStore } from '../dist/esm/signal/index.js'

test('HB-627 add. 12: duplicate tombstones merge max watermark and OR whole-chain at save', async () => {
	const store = new InMemorySignalStore()
	await store.saveSessionPruneTombstones('628111.1', [
		{ chainId: 'chain-a', evictedThrough: 5, wholeChain: false },
		{ chainId: 'chain-a', evictedThrough: 9, wholeChain: true },
		{ chainId: 'chain-b', evictedThrough: 3, wholeChain: true },
		{ chainId: 'chain-b', evictedThrough: 7, wholeChain: false }
	])

	const loaded = await store.loadSessionPruneTombstones('628111.1')
	assert.deepEqual(loaded, [
		{ chainId: 'chain-a', evictedThrough: 9, wholeChain: true },
		{ chainId: 'chain-b', evictedThrough: 7, wholeChain: true }
	])
})
