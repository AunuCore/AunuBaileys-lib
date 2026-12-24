// fix2352 (HB-625 addendum 38): lawful signed-pre-key
// signature/private bytes and a lawful message secret
// carrying a definitive field were persisted by the
// auth-state adapter; the in-memory store already
// refused them (fix2272). The adapter save boundary
// now judges the bytes. Fully offline.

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
const lawfulSignature = () => new Uint8Array(64).fill(9)
const lawfulSecret = () => new Uint8Array(32).fill(7)

const definitiveFields = [
	['error', 'store unavailable'],
	['errors', [{ message: 'store unavailable' }]],
	['acknowledged', false]
]

for (const [field, value] of definitiveFields) {
	test(`fix2352: adapter saveSignedPreKey signature bytes with a definitive ${field} field refuse invalid-record`, async () => {
		const store = adapterStore()
		const pair = await lawfulPair()
		await assert.rejects(
			store.saveSignedPreKey({ keyId: 3, keyPair: pair, signature: withDefinitive(lawfulSignature(), field, value) }),
			(err) => err.code === 'auth-state/invalid-record'
		)
		assert.equal(await store.loadSignedPreKey(3), undefined)
	})

	test(`fix2352: adapter saveSignedPreKey private bytes with a definitive ${field} field refuse invalid-record`, async () => {
		const store = adapterStore()
		const pair = await lawfulPair()
		await assert.rejects(
			store.saveSignedPreKey({
				keyId: 3,
				keyPair: { publicKey: pair.publicKey, privateKey: withDefinitive(pair.privateKey, field, value) },
				signature: lawfulSignature()
			}),
			(err) => err.code === 'auth-state/invalid-record'
		)
		assert.equal(await store.loadSignedPreKey(3), undefined)
	})

	test(`fix2352: adapter saveMessageSecret bytes with a definitive ${field} field refuse invalid-record`, async () => {
		const store = adapterStore()
		await assert.rejects(
			store.saveMessageSecret('628111@s.whatsapp.net', 'M1', withDefinitive(lawfulSecret(), field, value)),
			(err) => err.code === 'auth-state/invalid-record'
		)
		assert.equal(await store.loadMessageSecret('628111@s.whatsapp.net', 'M1'), undefined)
	})
}

test('fix2352 control: plain adapter signed pre-key and secret saves still land and read back', async () => {
	const store = adapterStore()
	const pair = await lawfulPair()
	await store.saveSignedPreKey({ keyId: 3, keyPair: pair, signature: lawfulSignature() })
	assert.deepEqual([...(await store.loadSignedPreKey(3)).signature], [...lawfulSignature()])
	await store.saveMessageSecret('628111@s.whatsapp.net', 'M1', lawfulSecret())
	assert.deepEqual([...(await store.loadMessageSecret('628111@s.whatsapp.net', 'M1'))], [...lawfulSecret()])
})

test('fix2352 contrast: error-only signature and secret keep invalid-record', async () => {
	const store = adapterStore()
	const pair = await lawfulPair()
	await assert.rejects(
		store.saveSignedPreKey({ keyId: 3, keyPair: pair, signature: { error: 'store unavailable' } }),
		(err) => err.code === 'auth-state/invalid-record'
	)
	await assert.rejects(
		store.saveMessageSecret('628111@s.whatsapp.net', 'M1', { error: 'store unavailable' }),
		(err) => err.code === 'auth-state/invalid-record'
	)
})
