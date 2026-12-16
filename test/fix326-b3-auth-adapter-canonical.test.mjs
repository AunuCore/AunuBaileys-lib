// fix326-b3-auth-adapter-canonical.test.mjs — batch 3.0.26
// B3 item 30 (HB-609 addendum 109): the auth-state adapter
// accepted non-canonical curve public keys (u >= p, bit 255
// set) at save and load while every other boundary refused
// them — an alias pin never matches a canonical peer key
// bytewise and wedges as identity-changed. The adapter now
// refuses the alias spelling at both boundaries.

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

// The alias spelling of a genuine key: bit 255 set. The
// engine's field arithmetic masks it, so pair proofs pass;
// bytewise consumers see a different key.
const aliasOf = (publicKey) => {
	const alias = new Uint8Array(publicKey)
	alias[32] |= 0x80
	return alias
}

const genuine = new EngineSignalProvider(new InMemorySignalStore())
const genuineIdentity = await genuine.identityKeyPair()
const genuineBundle = await genuine.ownPreKeyBundle({ oneTimeCount: 1 })

test('item 30: the adapter refuses an alias peer-identity pin at save', async () => {
	const auth = makeAuthStateFromStore(new MemoryAuthKeyValueStore())
	assert.equal(
		await codeOf(() => auth.signalStore.savePeerIdentity('628222.1', aliasOf(genuineIdentity.publicKey))),
		'auth-state/invalid-record'
	)
	assert.equal(await auth.signalStore.loadPeerIdentity('628222.1'), undefined, 'nothing landed')
})

test('item 30: the adapter refuses an alias identity at save', async () => {
	const auth = makeAuthStateFromStore(new MemoryAuthKeyValueStore())
	assert.equal(
		await codeOf(() =>
			auth.signalStore.saveIdentity({ publicKey: aliasOf(genuineIdentity.publicKey), privateKey: genuineIdentity.privateKey })
		),
		'auth-state/invalid-record'
	)
})

test('item 30: the adapter refuses alias pre-key and signed pre-key publics at save', async () => {
	const auth = makeAuthStateFromStore(new MemoryAuthKeyValueStore())
	const preKey = genuineBundle.preKeys[0]
	assert.equal(
		await codeOf(() =>
			auth.signalStore.savePreKey({
				keyId: preKey.keyId,
				keyPair: { publicKey: aliasOf(preKey.keyPair.publicKey), privateKey: preKey.keyPair.privateKey }
			})
		),
		'auth-state/invalid-record'
	)
	const signed = genuineBundle.signedPreKey
	assert.equal(
		await codeOf(() =>
			auth.signalStore.saveSignedPreKey({
				keyId: signed.keyId,
				keyPair: { publicKey: aliasOf(signed.keyPair.publicKey), privateKey: signed.keyPair.privateKey },
				signature: signed.signature
			})
		),
		'auth-state/invalid-record'
	)
})

test('item 30: a foreign-seeded alias pin is refused at load', async () => {
	const kv = new MemoryAuthKeyValueStore()
	const auth = makeAuthStateFromStore(kv)
	// Seed the alias pin through the raw key/value surface,
	// the way a foreign writer would have stored it.
	const aliasB64 = Buffer.from(aliasOf(genuineIdentity.publicKey)).toString('base64')
	await kv.set(`${auth.namespace}:peer-identity:628222.1`, aliasB64)
	assert.equal(await codeOf(() => auth.signalStore.loadPeerIdentity('628222.1')), 'auth-state/corrupt-record')
})

test('item 30 control: canonical keys still save and load', async () => {
	const auth = makeAuthStateFromStore(new MemoryAuthKeyValueStore())
	await auth.signalStore.savePeerIdentity('628222.1', genuineIdentity.publicKey)
	const loaded = await auth.signalStore.loadPeerIdentity('628222.1')
	assert.ok(loaded !== undefined && Buffer.from(loaded).equals(Buffer.from(genuineIdentity.publicKey)))
	await auth.signalStore.saveIdentity(genuineIdentity)
	assert.ok((await auth.signalStore.loadIdentity()) !== undefined)
})
