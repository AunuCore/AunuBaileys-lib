// fix311-1817 — HB-775 addendum 17: InMemorySignalStore
// onEvict was snapshotted unbound, so a method hook wrote
// its counter onto the store instead of the options object.

import assert from 'node:assert/strict'
import test from 'node:test'

import { InMemorySignalStore } from '../dist/esm/signal/index.js'

test('onEvict method runs with options as this', async () => {
	const options = {
		onEvict() {
			this.evictions = (this.evictions ?? 0) + 1
		}
	}
	const store = new InMemorySignalStore(options)
	for (let i = 0; i <= 1000; i += 1) await store.saveRetiredSenderKeyIds(`g${i}`, [i])
	assert.equal(options.evictions, 1)
	assert.equal(store.evictionCounts().senderKey, 1)
})
