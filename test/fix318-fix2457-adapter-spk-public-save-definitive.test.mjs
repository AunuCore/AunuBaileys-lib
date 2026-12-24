// fix2457 (HB-625 addendum 47): lawful signed-pre-key
// public bytes carrying a definitive field were
// persisted by the auth-state adapter and read back
// identical to the control (fix2352 judged the
// signature/private bytes, not the public arm). The
// adapter save boundary now judges the public bytes
// too. Fully offline.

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

const definitiveFields = [
	['error', 'store unavailable'],
	['errors', [{ message: 'store unavailable' }]],
	['acknowledged', false]
]

for (const [field, value] of definitiveFields) {
	test(`fix2457: adapter saveSignedPreKey public bytes with a definitive ${field} field refuse invalid-record`, async () => {
		const store = adapterStore()
		const pair = await lawfulPair()
		await assert.rejects(
			store.saveSignedPreKey({
				keyId: 3,
				keyPair: { publicKey: withDefinitive(pair.publicKey, field, value), privateKey: pair.privateKey },
				signature: lawfulSignature()
			}),
			(err) => err.code === 'auth-state/invalid-record'
		)
		assert.equal(await store.loadSignedPreKey(3), undefined)
	})
}

test('fix2457 control: plain adapter signed pre-key public bytes still land and read back', async () => {
	const store = adapterStore()
	const pair = await lawfulPair()
	await store.saveSignedPreKey({ keyId: 3, keyPair: pair, signature: lawfulSignature() })
	assert.deepEqual([...(await store.loadSignedPreKey(3)).keyPair.publicKey], [...pair.publicKey])
})

test('fix2457 control: empty definitive spellings on public bytes stay lawful', async () => {
	const store = adapterStore()
	const pair = await lawfulPair()
	const publicKey = new Uint8Array(pair.publicKey)
	publicKey.error = ''
	publicKey.errors = []
	publicKey.acknowledged = true
	await store.saveSignedPreKey({
		keyId: 3,
		keyPair: { publicKey, privateKey: pair.privateKey },
		signature: lawfulSignature()
	})
	assert.deepEqual([...(await store.loadSignedPreKey(3)).keyPair.publicKey], [...pair.publicKey])
})

test('fix2457 contrast: error-only public bytes keep invalid-record', async () => {
	const store = adapterStore()
	const pair = await lawfulPair()
	await assert.rejects(
		store.saveSignedPreKey({
			keyId: 3,
			keyPair: { publicKey: { error: 'store unavailable' }, privateKey: pair.privateKey },
			signature: lawfulSignature()
		}),
		(err) => err.code === 'auth-state/invalid-record'
	)
})
