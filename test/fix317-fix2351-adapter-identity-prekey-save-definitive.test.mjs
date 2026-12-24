// fix2351 (HB-625 addendum 37): lawful identity and
// pre-key key bytes carrying a definitive field were
// persisted by the auth-state adapter (the production
// path for every backend) and read back as lawful
// material; the in-memory store already refused them
// (fix2271). The adapter save boundary now judges the
// bytes. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider } from '../dist/esm/signal/index.js'
import { makeAuthStateFromStore, MemoryAuthKeyValueStore } from '../dist/esm/store/auth-state.js'

const adapterStore = () => makeAuthStateFromStore(new MemoryAuthKeyValueStore()).signalStore

const withDefinitive = (bytes, field, value) => {
	const answer = new Uint8Array(bytes)
	answer[field] = value
	return answer
}

const lawfulPair = async () => new EngineSignalProvider().identityKeyPair()

const definitiveFields = [
	['error', 'store unavailable'],
	['errors', [{ message: 'store unavailable' }]],
	['acknowledged', false]
]

for (const [field, value] of definitiveFields) {
	test(`fix2351: adapter saveIdentity public bytes with a definitive ${field} field refuse invalid-record`, async () => {
		const store = adapterStore()
		const pair = await lawfulPair()
		await assert.rejects(
			store.saveIdentity({ publicKey: withDefinitive(pair.publicKey, field, value), privateKey: pair.privateKey }),
			(err) => err.code === 'auth-state/invalid-record'
		)
		assert.equal(await store.loadIdentity(), undefined)
	})

	test(`fix2351: adapter saveIdentity private bytes with a definitive ${field} field refuse invalid-record`, async () => {
		const store = adapterStore()
		const pair = await lawfulPair()
		await assert.rejects(
			store.saveIdentity({ publicKey: pair.publicKey, privateKey: withDefinitive(pair.privateKey, field, value) }),
			(err) => err.code === 'auth-state/invalid-record'
		)
		assert.equal(await store.loadIdentity(), undefined)
	})

	test(`fix2351: adapter savePreKey public bytes with a definitive ${field} field refuse invalid-record`, async () => {
		const store = adapterStore()
		const pair = await lawfulPair()
		await assert.rejects(
			store.savePreKey({ keyId: 7, keyPair: { publicKey: withDefinitive(pair.publicKey, field, value), privateKey: pair.privateKey } }),
			(err) => err.code === 'auth-state/invalid-record'
		)
		assert.equal(await store.loadPreKey(7), undefined)
	})

	test(`fix2351: adapter savePreKey private bytes with a definitive ${field} field refuse invalid-record`, async () => {
		const store = adapterStore()
		const pair = await lawfulPair()
		await assert.rejects(
			store.savePreKey({ keyId: 7, keyPair: { publicKey: pair.publicKey, privateKey: withDefinitive(pair.privateKey, field, value) } }),
			(err) => err.code === 'auth-state/invalid-record'
		)
		assert.equal(await store.loadPreKey(7), undefined)
	})
}

test('fix2351 control: plain adapter identity and pre-key saves still land and read back', async () => {
	const store = adapterStore()
	const pair = await lawfulPair()
	await store.saveIdentity(pair)
	const loadedIdentity = await store.loadIdentity()
	assert.deepEqual([...loadedIdentity.publicKey], [...pair.publicKey])
	assert.deepEqual([...loadedIdentity.privateKey], [...pair.privateKey])
	await store.savePreKey({ keyId: 7, keyPair: pair })
	const loadedPreKey = await store.loadPreKey(7)
	assert.deepEqual([...loadedPreKey.keyPair.publicKey], [...pair.publicKey])
	assert.deepEqual([...loadedPreKey.keyPair.privateKey], [...pair.privateKey])
})

test('fix2351 contrast: error-only key bytes keep invalid-record', async () => {
	const store = adapterStore()
	const pair = await lawfulPair()
	await assert.rejects(
		store.saveIdentity({ publicKey: { error: 'store unavailable' }, privateKey: pair.privateKey }),
		(err) => err.code === 'auth-state/invalid-record'
	)
	await assert.rejects(
		store.savePreKey({ keyId: 7, keyPair: { publicKey: pair.publicKey, privateKey: { error: 'store unavailable' } } }),
		(err) => err.code === 'auth-state/invalid-record'
	)
})
