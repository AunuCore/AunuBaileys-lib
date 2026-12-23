// fix311-1786 — HB-1048 addendum 14: distribution refusal
// memo and walk cache refreshed only the inner set on a hit;
// the outer state-key map stayed FIFO.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const make = () => new EngineSignalProvider(new InMemorySignalStore(), { operationTimeoutMs: 5000 })

test('memo hit refreshes outer recency', () => {
	const provider = make()
	provider.noteDistributionRefusal('hot', 'k')
	for (let i = 0; i < 999; i += 1) provider.noteDistributionRefusal(`f${i}`, 'k')
	assert.equal(provider.distributionRefusalMemoHit('hot', 'k'), true)
	provider.noteDistributionRefusal('new', 'k')
	assert.equal(provider.distributionRefusalMemoHit('hot', 'k'), true, 'hot state key survives')
	assert.equal(provider.distributionRefusals.has('f0'), false, 'coldest filler is the victim')
})

test('note for an existing state key refreshes outer recency', () => {
	const provider = make()
	provider.noteDistributionRefusal('hot', 'k1')
	for (let i = 0; i < 999; i += 1) provider.noteDistributionRefusal(`f${i}`, 'k')
	provider.noteDistributionRefusal('hot', 'k2')
	provider.noteDistributionRefusal('new', 'k')
	assert.equal(provider.distributionRefusalMemoHit('hot', 'k1'), true, 'hot state key survives')
	assert.equal(provider.distributionRefusals.has('f0'), false)
})

test('walk cache hit refreshes outer recency', async () => {
	const provider = make()
	const chainKey = new Uint8Array(32).fill(7)
	await provider.walkChainKeyCached('hot', 'w', chainKey, 0, 1)
	for (let i = 0; i < 999; i += 1) await provider.walkChainKeyCached(`f${i}`, 'w', chainKey, 0, 1)
	await provider.walkChainKeyCached('hot', 'w', chainKey, 0, 1)
	await provider.walkChainKeyCached('new', 'w', chainKey, 0, 1)
	assert.equal(provider.distributionWalks.has('hot'), true, 'hot walk survives')
	assert.equal(provider.distributionWalks.has('f0'), false, 'coldest filler is the victim')
})
