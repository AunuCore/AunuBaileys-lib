// fix2354 (HB-625 addendum 40): a lawful peer pin,
// retired-id list and prune tombstone list carrying a
// definitive field were persisted by the auth-state
// adapter; the in-memory store already refused them
// (fix2222). The adapter save boundary now judges the
// bytes/array. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider } from '../dist/esm/signal/index.js'
import { makeAuthStateFromStore, MemoryAuthKeyValueStore } from '../dist/esm/store/auth-state.js'

const adapterStore = () => makeAuthStateFromStore(new MemoryAuthKeyValueStore()).signalStore

const withDefinitive = (value, field, fieldValue) => {
	const answer = Array.isArray(value) ? [...value] : new Uint8Array(value)
	answer[field] = fieldValue
	return answer
}

const lawfulPin = async () => {
	const provider = new EngineSignalProvider()
	const identity = await provider.identityKeyPair()
	return identity.publicKey
}

const definitiveFields = [
	['error', 'store unavailable'],
	['errors', [{ message: 'store unavailable' }]],
	['acknowledged', false]
]

for (const [field, value] of definitiveFields) {
	test(`fix2354: adapter savePeerIdentity bytes with a definitive ${field} field refuse invalid-record`, async () => {
		const store = adapterStore()
		await assert.rejects(
			store.savePeerIdentity('628111.0', withDefinitive(await lawfulPin(), field, value)),
			(err) => err.code === 'auth-state/invalid-record'
		)
		assert.equal(await store.loadPeerIdentity('628111.0'), undefined)
	})

	test(`fix2354: adapter saveRetiredSenderKeyIds array with a definitive ${field} field refuses invalid-record`, async () => {
		const store = adapterStore()
		await assert.rejects(
			store.saveRetiredSenderKeyIds('own:120363001@g.us', withDefinitive([1, 2], field, value)),
			(err) => err.code === 'auth-state/invalid-record'
		)
		assert.equal(await store.loadRetiredSenderKeyIds('own:120363001@g.us'), undefined)
	})

	test(`fix2354: adapter saveSessionPruneTombstones array with a definitive ${field} field refuses invalid-record`, async () => {
		const store = adapterStore()
		const tombstone = {
			chainId: Buffer.from(await lawfulPin()).toString('base64'),
			evictedThrough: 3,
			wholeChain: false
		}
		await assert.rejects(
			store.saveSessionPruneTombstones('628111.0', withDefinitive([tombstone], field, value)),
			(err) => err.code === 'auth-state/invalid-record'
		)
		assert.equal(await store.loadSessionPruneTombstones('628111.0'), undefined)
	})
}

test('fix2354: adapter tombstone evictedRanges array with a definitive field refuses invalid-record', async () => {
	const store = adapterStore()
	const tombstone = {
		chainId: Buffer.from(await lawfulPin()).toString('base64'),
		evictedThrough: 3,
		wholeChain: false,
		evictedRanges: withDefinitive([{ from: 0, through: 3 }], 'error', 'store unavailable')
	}
	await assert.rejects(
		store.saveSessionPruneTombstones('628111.0', [tombstone]),
		(err) => err.code === 'auth-state/invalid-record'
	)
	assert.equal(await store.loadSessionPruneTombstones('628111.0'), undefined)
})

test('fix2354 control: plain adapter saves still land and read back', async () => {
	const store = adapterStore()
	const pin = await lawfulPin()
	await store.savePeerIdentity('628111.0', pin)
	assert.deepEqual([...(await store.loadPeerIdentity('628111.0'))], [...pin])
	await store.saveRetiredSenderKeyIds('own:120363001@g.us', [1, 2])
	assert.deepEqual(await store.loadRetiredSenderKeyIds('own:120363001@g.us'), [1, 2])
	const tombstone = { chainId: Buffer.from(pin).toString('base64'), evictedThrough: 3, wholeChain: false }
	await store.saveSessionPruneTombstones('628111.0', [tombstone])
	assert.deepEqual(await store.loadSessionPruneTombstones('628111.0'), [tombstone])
})

test('fix2354 contrast: error-only saves keep invalid-record', async () => {
	const store = adapterStore()
	await assert.rejects(
		store.savePeerIdentity('628111.0', { error: 'store unavailable' }),
		(err) => err.code === 'auth-state/invalid-record'
	)
	await assert.rejects(
		store.saveRetiredSenderKeyIds('own:120363001@g.us', { error: 'store unavailable' }),
		(err) => err.code === 'auth-state/invalid-record'
	)
	await assert.rejects(
		store.saveSessionPruneTombstones('628111.0', { error: 'store unavailable' }),
		(err) => err.code === 'auth-state/invalid-record'
	)
})
