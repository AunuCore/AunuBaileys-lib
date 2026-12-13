// Fix batch 3.0.2 regression tests for the store layer:
// HB-625 addendum 1 (the R2 save-boundary guard never reached four
// InMemorySignalStore methods — saveIdentity, savePeerIdentity,
// saveRegistrationId, saveSession — so a string passed as key
// material was silently stored as zero-length bytes, destroying a
// valid identity, and non-string session records / non-numeric
// registration ids were stored verbatim to fail misleadingly at
// load).

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'
import { MemoryAuthKeyValueStore, makeAuthStateFromStore } from '../dist/esm/store/index.js'

const bytes = (length, fill) => new Uint8Array(length).fill(fill)
const prefixedPub = (fill) => {
	const out = new Uint8Array(33)
	out[0] = 0x05
	out.fill(fill, 1)
	return out
}
const b64Of = (arr) => Buffer.from(arr).toString('base64')
const sameBytes = (a, b) => Buffer.from(a).equals(Buffer.from(b))

const rejectsWithCode = async (promise, code) => {
	await assert.rejects(promise, (err) => {
		assert.ok(!(err instanceof TypeError), `expected a structured error, got raw TypeError: ${err.message}`)
		assert.equal(err.code, code)
		return true
	})
}

test('HB-625 add.1: InMemorySignalStore rejects a string identity instead of zeroing it', async () => {
	const store = new InMemorySignalStore()
	const code = 'signal/invalid-record'

	await rejectsWithCode(store.saveIdentity({ publicKey: b64Of(prefixedPub(1)), privateKey: bytes(32, 1) }), code)
	await rejectsWithCode(store.saveIdentity({ publicKey: prefixedPub(1), privateKey: b64Of(bytes(32, 1)) }), code)
	await rejectsWithCode(store.saveIdentity(undefined), code)
	await rejectsWithCode(store.saveIdentity(null), code)

	assert.equal(await store.loadIdentity(), undefined, 'no malformed identity was persisted')
})

test('HB-625 add.1: a rejected string save leaves a previously stored valid identity untouched', async () => {
	const store = new InMemorySignalStore()
	// HB-625 addendum 19: saves prove pair consistency.
	const valid = await new EngineSignalProvider(new InMemorySignalStore()).identityKeyPair()
	await store.saveIdentity(valid)

	await rejectsWithCode(
		store.saveIdentity({ publicKey: b64Of(prefixedPub(9)), privateKey: b64Of(bytes(32, 9)) }),
		'signal/invalid-record'
	)

	const loaded = await store.loadIdentity()
	assert.ok(sameBytes(loaded.publicKey, valid.publicKey), 'stored public key survived the rejected save')
	assert.ok(sameBytes(loaded.privateKey, valid.privateKey), 'stored private key survived the rejected save')
})

test('HB-625 add.1: InMemorySignalStore rejects a string peer identity instead of pinning zero bytes', async () => {
	const store = new InMemorySignalStore()

	await rejectsWithCode(store.savePeerIdentity('peer@s.whatsapp.net', b64Of(prefixedPub(2))), 'signal/invalid-record')
	assert.equal(await store.loadPeerIdentity('peer@s.whatsapp.net'), undefined, 'no zero-byte pin was persisted')

	const key = prefixedPub(5)
	await store.savePeerIdentity('peer@s.whatsapp.net', key)
	assert.ok(sameBytes(await store.loadPeerIdentity('peer@s.whatsapp.net'), key), 'valid peer identity roundtrips')
})

test('HB-625 add.1: InMemorySignalStore rejects non-numeric and out-of-domain registration ids', async () => {
	const store = new InMemorySignalStore()
	const code = 'signal/invalid-record'

	await rejectsWithCode(store.saveRegistrationId(Number.NaN), code)
	await rejectsWithCode(store.saveRegistrationId('12345'), code)
	await rejectsWithCode(store.saveRegistrationId(-1), code)
	await rejectsWithCode(store.saveRegistrationId(1.5), code)
	await rejectsWithCode(store.saveRegistrationId(undefined), code)

	assert.equal(await store.loadRegistrationId(), undefined, 'no malformed registration id was persisted')

	await store.saveRegistrationId(12345)
	assert.equal(await store.loadRegistrationId(), 12345, 'valid registration id roundtrips')
})

test('HB-625 add.1: InMemorySignalStore rejects a non-string session record at the save boundary', async () => {
	const store = new InMemorySignalStore()

	await rejectsWithCode(store.saveSession('peer@s.whatsapp.net', { not: 'a string' }), 'signal/invalid-record')
	await rejectsWithCode(store.saveSession('peer@s.whatsapp.net', 42), 'signal/invalid-record')
	assert.equal(await store.loadSession('peer@s.whatsapp.net'), undefined, 'no malformed session record was persisted')

	// HB-625 addendum 19: the save boundary refuses deep shapes
	// the load guard rejects, so the roundtrip control is a
	// genuine serialized session record from a live pair.
	const bobStore = new InMemorySignalStore()
	const bob = new EngineSignalProvider(bobStore)
	const bundle = await bob.ownPreKeyBundle({ oneTimeCount: 1 })
	const alice = new EngineSignalProvider(new InMemorySignalStore())
	await alice.processPeerBundle('bob', {
		registrationId: await bob.registrationId(),
		identityKey: (await bob.identityKeyPair()).publicKey,
		signedPreKey: {
			keyId: bundle.signedPreKey.keyId,
			publicKey: bundle.signedPreKey.keyPair.publicKey,
			signature: bundle.signedPreKey.signature
		},
		oneTimePreKey: { keyId: bundle.preKeys[0].keyId, publicKey: bundle.preKeys[0].keyPair.publicKey }
	})
	const pk = await alice.encryptForPeer('bob', new TextEncoder().encode('hello'))
	await bob.decryptFromPeer('alice', pk.kind, pk.body)
	const genuine = await bobStore.loadSession('alice.1')
	await store.saveSession('peer@s.whatsapp.net', genuine)
	assert.equal(await store.loadSession('peer@s.whatsapp.net'), genuine, 'valid session record roundtrips')
})

test('HB-625 add.1 parity: the auth-state adapter rejects the same four shapes with structured errors', async () => {
	const store = makeAuthStateFromStore(new MemoryAuthKeyValueStore()).signalStore

	await rejectsWithCode(
		store.saveIdentity({ publicKey: b64Of(prefixedPub(1)), privateKey: bytes(32, 1) }),
		'auth-state/invalid-record'
	)
	await rejectsWithCode(store.savePeerIdentity('peer@s.whatsapp.net', b64Of(prefixedPub(2))), 'auth-state/invalid-record')
	await rejectsWithCode(store.saveSession('peer@s.whatsapp.net', { not: 'a string' }), 'auth-state/invalid-record')
	// The adapter's id guard reports its own invalid-id code.
	await rejectsWithCode(store.saveRegistrationId(Number.NaN), 'auth-state/invalid-id')

	assert.equal(await store.loadIdentity(), undefined)
	assert.equal(await store.loadPeerIdentity('peer@s.whatsapp.net'), undefined)
	assert.equal(await store.loadSession('peer@s.whatsapp.net'), undefined)
	assert.equal(await store.loadRegistrationId(), undefined)
})
