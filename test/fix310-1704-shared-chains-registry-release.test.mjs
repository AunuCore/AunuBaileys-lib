// fix310-1704-shared-chains-registry-release.test.mjs —
// HB-1043 addendum 56 (fix1704): the shared-chains
// registry on a backend never released a namespace
// entry, so every namespace ever built over a
// long-lived backend left its chains object attached
// forever (invariant A: a collection with no eviction
// policy). The entry is now removed when the last
// instance of the namespace disposes.

import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import test from 'node:test'

import { MemoryAuthKeyValueStore, makeAuthStateFromStore } from '../dist/esm/store/auth-state.js'

const SYM = Symbol.for('aunucore.auth-state.shared-chains.v1')
const registrySize = (backend) => backend[SYM]?.size ?? 0
const preKeyRecord = (keyId) => {
	const { publicKey, privateKey } = generateKeyPairSync('x25519')
	const prefixed = new Uint8Array(33)
	prefixed[0] = 5
	prefixed.set(new Uint8Array(publicKey.export({ type: 'spki', format: 'der' }).subarray(-32)), 1)
	return {
		keyId,
		keyPair: { publicKey: prefixed, privateKey: new Uint8Array(privateKey.export({ type: 'pkcs8', format: 'der' }).subarray(-32)) }
	}
}

test('distinct namespaces release their registry entries on dispose', () => {
	const backend = new MemoryAuthKeyValueStore()
	for (let i = 0; i < 200; i += 1) {
		makeAuthStateFromStore(backend, { namespace: `ns${i}` }).dispose()
	}
	assert.equal(registrySize(backend), 0)
})

test('a shared namespace entry lives while a sibling instance lives', async () => {
	const backend = new MemoryAuthKeyValueStore()
	const a = makeAuthStateFromStore(backend, { namespace: 'shared' })
	const b = makeAuthStateFromStore(backend, { namespace: 'shared' })
	try {
		assert.equal(registrySize(backend), 1)
		a.dispose()
		assert.equal(registrySize(backend), 1, 'the entry survives while a sibling lives')
		await b.signalStore.savePreKey(preKeyRecord(7))
		assert.notEqual(await b.signalStore.loadPreKey(7), undefined, 'the surviving sibling still writes')
	} finally {
		b.dispose()
	}
	assert.equal(registrySize(backend), 0, 'the last dispose releases the entry')
})

test('a namespace rebuilt after full dispose reads the persisted records', async () => {
	const backend = new MemoryAuthKeyValueStore()
	const first = makeAuthStateFromStore(backend, { namespace: 'rebuilt' })
	await first.signalStore.savePreKey(preKeyRecord(9))
	first.dispose()
	// Batch 3.1.1 amendment (fix1765): the entry stays as a
	// tombstone until the namespace is idle; the collection
	// tail settles a tick after the save, then it releases.
	await new Promise((resolve) => setTimeout(resolve, 0))
	assert.equal(registrySize(backend), 0)
	const second = makeAuthStateFromStore(backend, { namespace: 'rebuilt' })
	try {
		assert.notEqual(await second.signalStore.loadPreKey(9), undefined, 'records survive the registry release')
	} finally {
		second.dispose()
	}
})
