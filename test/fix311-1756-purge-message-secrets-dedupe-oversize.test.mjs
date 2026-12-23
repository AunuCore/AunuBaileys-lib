// fix311-1756 — HB-795 addendum 126: purge neither deduped
// enumerated ids nor skipped out-of-domain remainders, so
// duplicates inflated `removed` and an oversize id wedged it.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const CHAT = '628111@s.whatsapp.net'

test('purge dedupes ids and skips oversize/forbidden remainders', async () => {
	const store = new InMemorySignalStore()
	await store.saveMessageSecret(CHAT, 'a', new Uint8Array(32).fill(7))
	await store.saveMessageSecret(CHAT, 'b', new Uint8Array(32).fill(8))
	let removeCalls = 0
	const originalRemove = store.removeMessageSecret.bind(store)
	store.removeMessageSecret = async (...args) => {
		removeCalls += 1
		return originalRemove(...args)
	}
	store.listIds = async () => [
		...Array.from({ length: 5000 }, () => `${CHAT}:a`),
		`${CHAT}:${'x'.repeat(100_000)}`,
		`${CHAT}:bad id`,
		`${CHAT}:b`
	]
	const provider = new EngineSignalProvider(store, { operationTimeoutMs: 5000 })
	const removed = await provider.purgeMessageSecretsForChat(CHAT)
	assert.equal(removed, 2, 'removed counts records, not duplicate enumerations')
	assert.equal(removeCalls, 2)
	assert.equal(await store.loadMessageSecret(CHAT, 'a'), undefined)
	assert.equal(await store.loadMessageSecret(CHAT, 'b'), undefined, 'valid id after the oversize id is purged')
})
