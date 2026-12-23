// fix311-1804 — HB-775 addendum 8: onStoreFailure was
// snapshotted unbound, so a method hook wrote to the provider.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

test('onStoreFailure method runs with options as this', () => {
	const options = {
		operationTimeoutMs: 5000,
		onStoreFailure() {
			this.failures = (this.failures ?? 0) + 1
		}
	}
	const provider = new EngineSignalProvider(new InMemorySignalStore(), options)
	provider.noteTombstoneLoadFailure('628111.0', new Error('slot down'))
	assert.equal(options.failures, 1)
})
