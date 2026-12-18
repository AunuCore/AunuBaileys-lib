// Follow-up 3 regression tests for the one-time pre-key high-water
// mark (HB-528 addendum facet 2). Same rig as the run-1452 probe —
// real EngineSignalProvider instances, a peer consuming the max id
// through a pkmsg decrypt, then a fresh bundle. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { SignalError } from '../dist/esm/kernel/errors.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const A_ID = '628111'
const B_ID = '628222'
const D_ID = '628444'

const withTimeout = (promise, ms, label) =>
	Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error(`TIMEOUT ${label}`)), ms))])

const bundleFor = async (a, bundle, oneTime) => ({
	registrationId: await a.registrationId(),
	identityKey: (await a.identityKeyPair()).publicKey,
	signedPreKey: {
		keyId: bundle.signedPreKey.keyId,
		publicKey: bundle.signedPreKey.keyPair.publicKey,
		signature: bundle.signedPreKey.signature
	},
	oneTimePreKey: { keyId: oneTime.keyId, publicKey: oneTime.keyPair.publicKey }
})

test('HB-528 facet 2: a consumed max id is never re-minted by the next bundle', async () => {
	const storeA = new InMemorySignalStore()
	const a = new EngineSignalProvider(storeA)
	const b = new EngineSignalProvider(new InMemorySignalStore())
	await withTimeout(a.identityKeyPair(), 10000, 'bootstrap A')
	await withTimeout(b.identityKeyPair(), 10000, 'bootstrap B')
	const bundle1 = await withTimeout(a.ownPreKeyBundle({ oneTimeCount: 5 }), 10000, 'bundle1')
	assert.deepEqual(
		bundle1.preKeys.map((record) => record.keyId),
		[31, 32, 33, 34, 35],
		'first bundle continues after the 30 bootstrap keys'
	)
	const max1 = bundle1.preKeys[4]
	// B initiates a session consuming exactly the max id.
	await withTimeout(b.processPeerBundle(A_ID, await bundleFor(a, bundle1, max1)), 10000, 'B processBundle')
	const enc = await withTimeout(b.encryptForPeer(A_ID, new TextEncoder().encode('hello-max')), 10000, 'B encrypt')
	const pt = await withTimeout(a.decryptFromPeer(B_ID, enc.kind, enc.body), 10000, 'A decrypt')
	assert.equal(new TextDecoder().decode(pt), 'hello-max')
	const idsAfter = await storeA.preKeyIds()
	assert.equal(idsAfter.includes(35), false, 'the consumed max id left the store')

	const bundle2 = await withTimeout(a.ownPreKeyBundle({ oneTimeCount: 5 }), 10000, 'bundle2')
	assert.deepEqual(
		bundle2.preKeys.map((record) => record.keyId),
		[36, 37, 38, 39, 40],
		'the next bundle continues past the consumed id instead of re-minting it'
	)
})

test('HB-528 facet 2: ids minted through the public generator are covered by the same mark', async () => {
	const storeA = new InMemorySignalStore()
	const a = new EngineSignalProvider(storeA)
	const b = new EngineSignalProvider(new InMemorySignalStore())
	await withTimeout(a.identityKeyPair(), 10000, 'bootstrap A')
	await withTimeout(b.identityKeyPair(), 10000, 'bootstrap B')
	const minted = await withTimeout(a.generatePreKeys(31, 5), 10000, 'public mint 31..35')
	assert.deepEqual(minted.map((record) => record.keyId), [31, 32, 33, 34, 35])
	const bundle1 = await withTimeout(a.ownPreKeyBundle({ oneTimeCount: 0 }), 10000, 'bundle with no one-time keys')
	const max1 = minted[4]
	await withTimeout(b.processPeerBundle(A_ID, await bundleFor(a, bundle1, max1)), 10000, 'B processBundle')
	const enc = await withTimeout(b.encryptForPeer(A_ID, new TextEncoder().encode('hello-max')), 10000, 'B encrypt')
	await withTimeout(a.decryptFromPeer(B_ID, enc.kind, enc.body), 10000, 'A decrypt consumes 35')

	const bundle2 = await withTimeout(a.ownPreKeyBundle({ oneTimeCount: 5 }), 10000, 'bundle2')
	assert.deepEqual(
		bundle2.preKeys.map((record) => record.keyId),
		[36, 37, 38, 39, 40],
		'a publicly minted id, once consumed, is not re-minted either'
	)
})

test('HB-528 facet 2: an unconsumed published id still decrypts (control)', async () => {
	const storeA = new InMemorySignalStore()
	const a = new EngineSignalProvider(storeA)
	const d = new EngineSignalProvider(new InMemorySignalStore())
	await withTimeout(a.identityKeyPair(), 10000, 'bootstrap A')
	await withTimeout(d.identityKeyPair(), 10000, 'bootstrap D')
	const bundle1 = await withTimeout(a.ownPreKeyBundle({ oneTimeCount: 5 }), 10000, 'bundle1')
	await withTimeout(d.processPeerBundle(A_ID, await bundleFor(a, bundle1, bundle1.preKeys[0])), 10000, 'D processBundle')
	const enc = await withTimeout(d.encryptForPeer(A_ID, new TextEncoder().encode('control-31')), 10000, 'D encrypt')
	const pt = await withTimeout(a.decryptFromPeer(D_ID, enc.kind, enc.body), 10000, 'A decrypt control')
	assert.equal(new TextDecoder().decode(pt), 'control-31')
})

test('HB-528 facet 2: minting past MAX_KEY_ID fails structured instead of minting an out-of-range id', async () => {
	const e = new EngineSignalProvider(new InMemorySignalStore())
	await withTimeout(e.identityKeyPair(), 10000, 'bootstrap E')
	const top = await withTimeout(e.generatePreKeys(2147483647, 1), 10000, 'mint max id')
	assert.equal(top[0].keyId, 2147483647)
	await assert.rejects(
		() => withTimeout(e.ownPreKeyBundle({ oneTimeCount: 1 }), 10000, 'bundle after max'),
		(err) => {
			assert.ok(err instanceof SignalError, `expected a SignalError, got ${err?.constructor?.name}: ${err?.message}`)
			assert.equal(err.code, 'signal/pre-key-id-exhausted')
			return true
		}
	)
	// The provider stays usable: a bundle with no one-time keys still works.
	const bundle = await withTimeout(e.ownPreKeyBundle({ oneTimeCount: 0 }), 10000, 'bundle with no one-time keys')
	assert.equal(bundle.preKeys.length, 0)
	assert.ok(bundle.signedPreKey !== undefined)
})
