// Follow-up-2 regression tests (HB-528 addendum, run-1445): pre-key
// minting is a load-modify-save over shared store state, and
// ownPreKeyBundle / generatePreKeys / generateSignedPreKey used to run
// it without the serializeOp chain every other load-modify-save method
// in EngineSignalProvider uses. Two concurrent bundle mints read the
// same snapshot and handed out the SAME key ids with DIFFERENT key
// material; the later save overwrote the earlier, so the first
// bundle's keys were dead in the store and a peer encrypting to the
// loser bundle got a decrypt failure. All three minting entry points
// now run inside the shared 'prekeys' chain. Each test below is the
// run-1445 probe shape (P1/P2/P3) and FAILS against the pre-fix build.
//
// All tests are offline and run against the built dist output.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const enc = new TextEncoder()
const dec = new TextDecoder()

const A_ID = '628111'
const B_ID = '628222'

const eq = (a, b) => a.byteLength === b.byteLength && a.every((x, i) => x === b[i])

const peerBundleFor = async (a, bundle) => {
	const identityA = await a.identityKeyPair()
	const regA = await a.registrationId()
	const oneTime = bundle.preKeys[0]
	assert.ok(oneTime)
	return {
		registrationId: regA,
		identityKey: identityA.publicKey,
		signedPreKey: {
			keyId: bundle.signedPreKey.keyId,
			publicKey: bundle.signedPreKey.keyPair.publicKey,
			signature: bundle.signedPreKey.signature
		},
		oneTimePreKey: { keyId: oneTime.keyId, publicKey: oneTime.keyPair.publicKey }
	}
}

test('HB-528 addendum: two concurrent rotating bundles mint distinct signed key ids and disjoint one-time ids', async () => {
	const store = new InMemorySignalStore()
	const a = new EngineSignalProvider(store)
	await a.identityKeyPair()
	const [first, second] = await Promise.all([
		a.ownPreKeyBundle({ oneTimeCount: 5, rotateSignedPreKey: true }),
		a.ownPreKeyBundle({ oneTimeCount: 5, rotateSignedPreKey: true })
	])
	// Serialised in call order: the first mint rotates 1 -> 2, the
	// second 2 -> 3. Pre-fix both read the stored id 1 and minted id 2
	// with different key material.
	assert.deepEqual(
		[first.signedPreKey.keyId, second.signedPreKey.keyId],
		[2, 3],
		'two concurrent rotations must mint successive key ids, never the same one twice'
	)
	assert.equal(
		eq(first.signedPreKey.keyPair.publicKey, second.signedPreKey.keyPair.publicKey),
		false,
		'the two signed pre-keys must be different key material'
	)
	assert.deepEqual(
		first.preKeys.map((record) => record.keyId),
		[31, 32, 33, 34, 35],
		'the first bundle takes the ids after the bootstrap batch'
	)
	assert.deepEqual(
		second.preKeys.map((record) => record.keyId),
		[36, 37, 38, 39, 40],
		'the second bundle must continue after the first, never re-mint its ids'
	)
	const storedSigned = await store.loadSignedPreKey()
	assert.ok(storedSigned)
	assert.equal(
		eq(storedSigned.keyPair.publicKey, second.signedPreKey.keyPair.publicKey),
		true,
		'the store must hold the second (latest) signed pre-key'
	)
	const stored31 = await store.loadPreKey(31)
	assert.ok(stored31)
	assert.equal(
		eq(stored31.keyPair.publicKey, first.preKeys[0].keyPair.publicKey),
		true,
		'the first bundle one-time key must survive in the store, not be overwritten by the second mint'
	)
})

test('HB-528 addendum: two concurrent non-rotating bundles mint disjoint one-time ids', async () => {
	const store = new InMemorySignalStore()
	const a = new EngineSignalProvider(store)
	await a.identityKeyPair()
	const [first, second] = await Promise.all([
		a.ownPreKeyBundle({ oneTimeCount: 5 }),
		a.ownPreKeyBundle({ oneTimeCount: 5 })
	])
	assert.deepEqual(
		first.preKeys.map((record) => record.keyId),
		[31, 32, 33, 34, 35]
	)
	assert.deepEqual(
		second.preKeys.map((record) => record.keyId),
		[36, 37, 38, 39, 40],
		'the second bundle must continue after the first, never re-mint its ids'
	)
	const stored31 = await store.loadPreKey(31)
	assert.ok(stored31)
	assert.equal(
		eq(stored31.keyPair.publicKey, second.preKeys[0].keyPair.publicKey),
		false,
		'the store must hold the first bundle key for id 31, not the second mint'
	)
})

test('HB-528 addendum: both concurrent bundles decrypt — the loser bundle is alive, not dead in the store', async () => {
	const storeA = new InMemorySignalStore()
	const a = new EngineSignalProvider(storeA)
	const b = new EngineSignalProvider(new InMemorySignalStore())
	await a.identityKeyPair()
	await b.identityKeyPair()
	const [loser, winner] = await Promise.all([
		a.ownPreKeyBundle({ oneTimeCount: 1 }),
		a.ownPreKeyBundle({ oneTimeCount: 1 })
	])
	assert.notEqual(
		loser.preKeys[0].keyId,
		winner.preKeys[0].keyId,
		'the two bundles must carry different one-time key ids'
	)

	const tryDecrypt = async (peer, bundle, tag) => {
		await peer.processPeerBundle(A_ID, await peerBundleFor(a, bundle))
		const ct = await peer.encryptForPeer(A_ID, enc.encode('hello ' + tag))
		return dec.decode(await a.decryptFromPeer(B_ID, ct.kind, ct.body))
	}
	assert.equal(await tryDecrypt(b, loser, 'loser'), 'hello loser')

	// The winner run needs a fresh peer session, but the SAME peer
	// identity: A pins B's identity on the first decrypt, so a new
	// identity for the same peer id would fail TOFU.
	const storeB2 = new InMemorySignalStore()
	const idB = await b.identityKeyPair()
	const regB = await b.registrationId()
	await storeB2.saveIdentity({ publicKey: idB.publicKey, privateKey: idB.privateKey })
	await storeB2.saveRegistrationId(regB)
	const b2 = new EngineSignalProvider(storeB2)
	assert.equal(await tryDecrypt(b2, winner, 'winner'), 'hello winner')
})
