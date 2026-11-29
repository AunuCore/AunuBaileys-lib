// Follow-up regression tests (HB-528, provider side): a fresh
// EngineSignalProvider must bootstrap its signed pre-key and an
// initial one-time pre-key batch as part of identity initialisation,
// so the first inbound pre-key message decrypts without any manual
// generate step, and ownPreKeyBundle must hand out publishable
// material with correct rotation semantics. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import {
	EngineSignalProvider,
	InMemorySignalStore,
	UnconnectedSignalProvider
} from '../dist/esm/signal/index.js'

const enc = new TextEncoder()
const dec = new TextDecoder()

const A_ID = '628111'
const B_ID = '628222'

test('fresh provider: identityKeyPair() alone bootstraps signed pre-key and 30 one-time pre-keys', async () => {
	const store = new InMemorySignalStore()
	const provider = new EngineSignalProvider(store)
	await provider.identityKeyPair()
	const signed = await store.loadSignedPreKey()
	assert.ok(signed, 'a signed pre-key must exist after identity initialisation')
	assert.equal(signed.keyId, 1)
	assert.equal(signed.signature.byteLength, 64)
	const ids = await store.preKeyIds()
	assert.equal(ids.length, 30)
	assert.deepEqual(
		[...ids].sort((x, y) => x - y),
		Array.from({ length: 30 }, (_, i) => i + 1)
	)
})

test('fresh provider decrypts the first pre-key message from a peer with no manual generate step', async () => {
	const a = new EngineSignalProvider(new InMemorySignalStore())
	const b = new EngineSignalProvider(new InMemorySignalStore())

	// The bundle a server would hand out for A: built only from A's
	// identity plus the bundle material A itself reports — nobody
	// calls generateSignedPreKey/generatePreKeys by hand.
	const bundleA = await a.ownPreKeyBundle({ oneTimeCount: 1 })
	assert.equal(bundleA.preKeys.length, 1)
	const identityA = await a.identityKeyPair()
	const registrationA = await a.registrationId()
	const oneTime = bundleA.preKeys[0]
	assert.ok(oneTime)
	await b.processPeerBundle(A_ID, {
		registrationId: registrationA,
		identityKey: identityA.publicKey,
		signedPreKey: {
			keyId: bundleA.signedPreKey.keyId,
			publicKey: bundleA.signedPreKey.keyPair.publicKey,
			signature: bundleA.signedPreKey.signature
		},
		oneTimePreKey: { keyId: oneTime.keyId, publicKey: oneTime.keyPair.publicKey }
	})

	const plaintext = enc.encode('first inbound message')
	const encrypted = await b.encryptForPeer(A_ID, plaintext)
	assert.equal(encrypted.kind, 'pkmsg')
	const decrypted = await a.decryptFromPeer(B_ID, encrypted.kind, encrypted.body)
	assert.equal(dec.decode(decrypted), 'first inbound message')
})

test('ownPreKeyBundle: fresh batch continues after the initial ids; oneTimeCount 0 yields none', async () => {
	const store = new InMemorySignalStore()
	const provider = new EngineSignalProvider(store)
	await provider.identityKeyPair()
	const bundle = await provider.ownPreKeyBundle({ oneTimeCount: 5 })
	assert.equal(bundle.signedPreKeyChanged, false)
	assert.equal(bundle.signedPreKey.keyId, 1)
	assert.deepEqual(
		bundle.preKeys.map((record) => record.keyId),
		[31, 32, 33, 34, 35]
	)
	assert.equal((await store.preKeyIds()).length, 35)

	const empty = await provider.ownPreKeyBundle({ oneTimeCount: 0 })
	assert.deepEqual(empty.preKeys, [])
	assert.equal(empty.signedPreKeyChanged, false)
})

test('ownPreKeyBundle: rotation bumps the signed pre-key id and reports the change', async () => {
	const store = new InMemorySignalStore()
	const provider = new EngineSignalProvider(store)
	const before = await provider.ownPreKeyBundle({ oneTimeCount: 0 })
	assert.equal(before.signedPreKey.keyId, 1)
	assert.equal(before.signedPreKeyChanged, false)

	const rotated = await provider.ownPreKeyBundle({ oneTimeCount: 0, rotateSignedPreKey: true })
	assert.equal(rotated.signedPreKeyChanged, true)
	assert.equal(rotated.signedPreKey.keyId, 2)
	assert.equal((await store.loadSignedPreKey())?.keyId, 2)

	const again = await provider.ownPreKeyBundle({ oneTimeCount: 0, rotateSignedPreKey: true })
	assert.equal(again.signedPreKey.keyId, 3)
	assert.equal(again.signedPreKeyChanged, true)
})

test('ownPreKeyBundle: out-of-range oneTimeCount is a structured error', async () => {
	const provider = new EngineSignalProvider(new InMemorySignalStore())
	await assert.rejects(
		() => provider.ownPreKeyBundle({ oneTimeCount: 1001 }),
		(err) => err.name === 'SignalError' && err.code === 'signal/invalid-argument'
	)
	await assert.rejects(
		() => provider.ownPreKeyBundle({ oneTimeCount: -1 }),
		(err) => err.name === 'SignalError' && err.code === 'signal/invalid-argument'
	)
})

test('unconnected provider: ownPreKeyBundle fails with the same not-connected error as the other methods', async () => {
	const provider = new UnconnectedSignalProvider()
	await assert.rejects(
		() => provider.ownPreKeyBundle({ oneTimeCount: 5 }),
		(err) => err.name === 'SignalError' && err.code === 'signal/not-connected'
	)
})
