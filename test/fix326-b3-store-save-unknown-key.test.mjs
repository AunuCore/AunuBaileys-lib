// fix326-b3-store-save-unknown-key.test.mjs — batch 3.0.26
// B3 item 74 (HB-729 addendum 34): saveIdentity / savePreKey
// / saveSignedPreKey in both bundled stores silently dropped
// unknown record keys (including inside keyPair) while the
// save resolved. The key sets are now closed at save.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'
import { MemoryAuthKeyValueStore, makeAuthStateFromStore } from '../dist/esm/store/index.js'

const codeOf = async (fn) => {
	try {
		await fn()
		return 'NO-THROW'
	} catch (err) {
		return err && typeof err.code === 'string' ? err.code : `RAW:${String(err)}`
	}
}

const genuine = new EngineSignalProvider(new InMemorySignalStore())
const genuineIdentity = await genuine.identityKeyPair()
const genuineBundle = await genuine.ownPreKeyBundle({ oneTimeCount: 1 })
const genuinePreKey = genuineBundle.preKeys[0]
const genuineSigned = genuineBundle.signedPreKey

const bothStores = () => [
	['memory', new InMemorySignalStore(), 'signal/invalid-record'],
	['adapter', makeAuthStateFromStore(new MemoryAuthKeyValueStore()).signalStore, 'auth-state/invalid-record']
]

test('item 74: saveIdentity refuses an unknown key in both stores', async () => {
	for (const [name, store, code] of bothStores()) {
		assert.equal(
			await codeOf(() => store.saveIdentity({ ...genuineIdentity, registrationId: 5 })),
			code,
			`${name} saveIdentity`
		)
	}
})

test('item 74: savePreKey refuses unknown record and keyPair keys in both stores', async () => {
	for (const [name, store, code] of bothStores()) {
		assert.equal(await codeOf(() => store.savePreKey({ ...genuinePreKey, extra: 1 })), code, `${name} record key`)
		assert.equal(
			await codeOf(() =>
				store.savePreKey({ keyId: genuinePreKey.keyId, keyPair: { ...genuinePreKey.keyPair, extra: 1 } })
			),
			code,
			`${name} keyPair key`
		)
	}
})

test('item 74: saveSignedPreKey refuses an unknown key in both stores', async () => {
	for (const [name, store, code] of bothStores()) {
		assert.equal(await codeOf(() => store.saveSignedPreKey({ ...genuineSigned, extra: 1 })), code, `${name} signed key`)
	}
})

test('item 74 control: genuine records still save and load in both stores', async () => {
	for (const [name, store] of bothStores()) {
		await store.saveIdentity(genuineIdentity)
		await store.savePreKey(genuinePreKey)
		await store.saveSignedPreKey(genuineSigned)
		assert.ok((await store.loadIdentity()) !== undefined, `${name} identity`)
		assert.ok((await store.loadPreKey(genuinePreKey.keyId)) !== undefined, `${name} pre-key`)
		assert.ok((await store.loadSignedPreKey()) !== undefined, `${name} signed pre-key`)
	}
})
