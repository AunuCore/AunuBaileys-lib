// fix2222 (HB-625 addendum 30): the bundled in-memory store
// accepted a lawful identity pin / retired-id list / prune
// tombstone list carrying a definitive field and read it back
// as lawful — the writer-side definitive judgement was missing
// at the store boundary. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const withDefinitiveBytes = (bytes, field) => {
	const answer = new Uint8Array(bytes)
	if (field === 'error') answer.error = 'store unavailable'
	else answer.acknowledged = false
	return answer
}

const withDefinitiveList = (list, field) => {
	const answer = [...list]
	if (field === 'error') answer.error = 'store unavailable'
	else answer.acknowledged = false
	return answer
}

const lawfulPin = async () => {
	const provider = new EngineSignalProvider()
	const identity = await provider.identityKeyPair()
	return identity.publicKey
}

for (const field of ['error', 'acknowledged']) {
	test(`fix2222: savePeerIdentity bytes with a definitive ${field} field refuse invalid-record`, async () => {
		const store = new InMemorySignalStore()
		await assert.rejects(store.savePeerIdentity('628111.0', withDefinitiveBytes(await lawfulPin(), field)), (err) => err.code === 'signal/invalid-record')
		assert.equal(await store.loadPeerIdentity('628111.0'), undefined)
	})

	test(`fix2222: saveRetiredSenderKeyIds array with a definitive ${field} field refuses invalid-record`, async () => {
		const store = new InMemorySignalStore()
		await assert.rejects(store.saveRetiredSenderKeyIds('own:120363001@g.us', withDefinitiveList([1, 2], field)), (err) => err.code === 'signal/invalid-record')
		assert.equal(await store.loadRetiredSenderKeyIds('own:120363001@g.us'), undefined)
	})

	test(`fix2222: saveSessionPruneTombstones array with a definitive ${field} field refuses invalid-record`, async () => {
		const store = new InMemorySignalStore()
		const tombstone = {
			chainId: Buffer.from(await lawfulPin()).toString('base64'),
			evictedThrough: 3,
			wholeChain: false
		}
		await assert.rejects(store.saveSessionPruneTombstones('628111.0', withDefinitiveList([tombstone], field)), (err) => err.code === 'signal/invalid-record')
		assert.equal(await store.loadSessionPruneTombstones('628111.0'), undefined)
	})
}

test('fix2222 control: plain saves still land and read back', async () => {
	const store = new InMemorySignalStore()
	const pin = await lawfulPin()
	await store.savePeerIdentity('628111.0', pin)
	assert.deepEqual(await store.loadPeerIdentity('628111.0'), pin)
	await store.saveRetiredSenderKeyIds('own:120363001@g.us', [1, 2])
	assert.deepEqual(await store.loadRetiredSenderKeyIds('own:120363001@g.us'), [1, 2])
	const tombstone = { chainId: Buffer.from(pin).toString('base64'), evictedThrough: 3, wholeChain: false }
	await store.saveSessionPruneTombstones('628111.0', [tombstone])
	assert.deepEqual(await store.loadSessionPruneTombstones('628111.0'), [tombstone])
})

test('fix2222 contrast: error-only saves still refuse invalid-record', async () => {
	const store = new InMemorySignalStore()
	await assert.rejects(store.savePeerIdentity('628111.0', { error: 'store unavailable' }), (err) => err.code === 'signal/invalid-record')
	await assert.rejects(store.saveRetiredSenderKeyIds('own:120363001@g.us', { error: 'store unavailable' }), (err) => err.code === 'signal/invalid-record')
	await assert.rejects(store.saveSessionPruneTombstones('628111.0', { error: 'store unavailable' }), (err) => err.code === 'signal/invalid-record')
})
