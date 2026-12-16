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
//
// Note (batch 3.0.25, HB-627 add. 17): tombstone chainIds
// are canonical public keys; the fixtures below use real
// canonical spellings (0x05 || u) for that domain.

import assert from 'node:assert/strict'
import test from 'node:test'

import { InMemorySignalStore } from '../dist/esm/signal/index.js'

const chainIdOf = (u) => {
	const bytes = new Uint8Array(33)
	bytes[0] = 0x05
	bytes[1] = u
	return Buffer.from(bytes).toString('base64')
}
const CHAIN_A = chainIdOf(9)
const CHAIN_B = chainIdOf(10)

test('HB-627 add. 12: duplicate tombstones merge max watermark and OR whole-chain at save', async () => {
	const store = new InMemorySignalStore()
	await store.saveSessionPruneTombstones('628111.1', [
		{ chainId: CHAIN_A, evictedThrough: 5, wholeChain: false },
		{ chainId: CHAIN_A, evictedThrough: 9, wholeChain: true },
		{ chainId: CHAIN_B, evictedThrough: 3, wholeChain: true },
		{ chainId: CHAIN_B, evictedThrough: 7, wholeChain: false }
	])

	const loaded = await store.loadSessionPruneTombstones('628111.1')
	assert.deepEqual(loaded, [
		{ chainId: CHAIN_A, evictedThrough: 9, wholeChain: true },
		{ chainId: CHAIN_B, evictedThrough: 7, wholeChain: true }
	])
})
