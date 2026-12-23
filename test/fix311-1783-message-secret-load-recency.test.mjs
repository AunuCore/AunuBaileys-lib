// fix311-1783 — HB-1046 addendum 10: loadMessageSecret did
// not refresh recency, so a hot secret evicted before cold ones.

import assert from 'node:assert/strict'
import test from 'node:test'

import { InMemorySignalStore } from '../dist/esm/signal/index.js'

const CHAT = '628111@s.whatsapp.net'
const secret = (fill) => new Uint8Array(32).fill(fill)

test('a loaded secret survives the next cap eviction', async () => {
	const store = new InMemorySignalStore()
	for (let i = 0; i < 10_000; i += 1) {
		await store.saveMessageSecret(CHAT, `m${i}`, secret(7))
	}
	assert.deepEqual(await store.loadMessageSecret(CHAT, 'm0'), secret(7))
	await store.saveMessageSecret(CHAT, 'new', secret(9))
	assert.deepEqual(await store.loadMessageSecret(CHAT, 'm0'), secret(7), 'hot secret survives')
	assert.equal(await store.loadMessageSecret(CHAT, 'm1'), undefined, 'coldest secret is the victim')
})
