// fix1542-message-secret-purge-abandon.test.mjs — HB-1059
// addendum 12 (batch 3.0.31 item 74): the message-secret
// purge loop had no abandon checkpoint — after the caller's
// operation timeout the zombie loop kept deleting while
// holding the message-secrets chain, failing every queued
// secret operation behind it. The loop now stops at the
// first iteration after abandonment; landed removals are
// idempotent and a later purge finishes the rest.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test('an abandoned purge stops deleting and frees the chain', async () => {
	class SlowPurgeStore extends InMemorySignalStore {
		constructor() {
			super()
			this.removals = 0
		}
		async listIds(type) {
			return type === 'message-secret' ? Array.from({ length: 400 }, (_, i) => `chat:m${i}`) : []
		}
		async removeMessageSecret() {
			await sleep(2)
			this.removals += 1
		}
		async loadMessageSecret() {
			return undefined
		}
	}
	const store = new SlowPurgeStore()
	const provider = new EngineSignalProvider(store, { operationTimeoutMs: 60 })
	await assert.rejects(provider.purgeMessageSecretsForChat('chat'), (err) => err.code === 'signal/lock-timeout')
	const atTimeout = store.removals
	assert.ok(atTimeout > 0, 'some removals landed before the timeout')
	// The chain must be free now: a queued load resolves instead of timing out behind the zombie.
	assert.equal(await provider.loadMessageSecret('chat', 'm0'), undefined)
	await sleep(300)
	assert.ok(store.removals - atTimeout <= 1, `removals must stop after abandonment (atTimeout=${atTimeout}, later=${store.removals})`)
	assert.ok(store.removals < 400, 'the zombie must not run to completion')
})
