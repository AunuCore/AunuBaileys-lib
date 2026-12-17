// fix308-b-store.test.mjs — Batch B regression tests for release
// 3.0.8 (auth-state / store layer):
// - HB-759 add. 1: the auth-state adapter's sticky eviction
//   suppression starved the onEvict hook during a prolonged
//   over-cap eviction stream — only the first batch was ever
//   delivered. Suppression now also lifts when an over-cap save's
//   own key is not part of the last notified batch (such a save
//   cannot be a hop of the hook's rescue chain).
// - HB-860 add. 1: the HB-860 save-side heal was unreachable
//   through the provider — both mint paths load the high-water
//   mark first, and the load threw on a corrupt stored mark
//   before any save could overwrite it. The provider now treats
//   the adapter's corrupt-record mark as absent and the next
//   persist heals the slot.
// - HB-864 / HB-890 (store surface): the auth-state adapter
//   enumerates signed pre-key ids, session addresses and peer
//   identity ids, and a reseed over the adapter drops the stored
//   sessions and pins bound to the replaced identity.
//
// Harness follows the fix305-store style: makeAuthStateFromStore
// over a MemoryAuthKeyValueStore backend, deterministic + offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

// HB-625 addendum 19: adapter saves prove the record shape.
const genuineSessionText = async () => {
	const sa = new InMemorySignalStore()
	const sb = new InMemorySignalStore()
	const a = new EngineSignalProvider(sa)
	const b = new EngineSignalProvider(sb)
	const bundle = await b.ownPreKeyBundle({ oneTimeCount: 1 })
	await a.processPeerBundle('628222', {
		registrationId: await b.registrationId(),
		identityKey: (await b.identityKeyPair()).publicKey,
		signedPreKey: { keyId: bundle.signedPreKey.keyId, publicKey: bundle.signedPreKey.keyPair.publicKey, signature: bundle.signedPreKey.signature },
		oneTimePreKey: { keyId: bundle.preKeys[0].keyId, publicKey: bundle.preKeys[0].keyPair.publicKey }
	})
	await a.encryptForPeer('628222', new TextEncoder().encode('seed'))
	return sa.loadSession('628222.1')
}
import { makeAuthStateFromStore, MemoryAuthKeyValueStore } from '../dist/esm/store/index.js'

const enc = new TextEncoder()
const dec = new TextDecoder()

const hasCode = (code) => (err) => err !== null && typeof err === 'object' && err.code === code

// ---- HB-759 addendum 1 -------------------------------------------------------

test('HB-759 add.1: the adapter onEvict hook keeps hearing batches during a prolonged over-cap eviction stream', async () => {
	const backend = new MemoryAuthKeyValueStore()
	let hookCalls = 0
	const auth = makeAuthStateFromStore(backend, {
		onEvict: () => {
			hookCalls += 1
		}
	})
	// Seed the session collection exactly to its 2000 cap directly
	// through the backend (adapter saves would trim as they go).
	const pad = (n) => `peer${String(n).padStart(4, '0')}`
	for (let i = 1; i <= 2000; i += 1) {
		await backend.set(`default:session:${pad(i)}`, 'blob')
	}

	// Three unrelated over-cap saves in a row: every one evicts,
	// and every eviction batch must reach the hook. Pre-fix the
	// sticky suppression delivered only the first batch (the
	// counts proved the evictions kept happening).
	const sessionText = await genuineSessionText()
	await auth.signalStore.saveSession('zz-a', sessionText)
	await auth.signalStore.saveSession('zz-b', sessionText)
	await auth.signalStore.saveSession('zz-c', sessionText)
	assert.equal(auth.evictionCounts().session, 3, 'all three evictions are counted')
	assert.equal(hookCalls, 3, 'all three eviction batches were delivered to the hook')
})

// ---- HB-860 addendum 1 -------------------------------------------------------

test('HB-860 add.1: a corrupt stored high-water mark heals through the provider mint paths', async () => {
	const backend = new MemoryAuthKeyValueStore()
	const auth = makeAuthStateFromStore(backend)
	await backend.set('default:pre-key-high-water', 'abc')
	const provider = new EngineSignalProvider(auth.signalStore)

	// Pre-fix both mint paths rejected with signal/prekey-failed:
	// the load threw on the corrupt mark before the HB-860
	// save-side heal could ever run.
	const bundle = await provider.ownPreKeyBundle({ oneTimeCount: 5 })
	assert.equal(bundle.preKeys.length, 5)
	const more = await provider.generatePreKeys(500, 3)
	assert.equal(more.length, 3)

	const healed = await auth.signalStore.loadPreKeyHighWater()
	assert.ok(typeof healed === 'number' && healed >= 502, `the stored mark was overwritten with a valid value, got ${healed}`)
})

test('HB-860 add.1 control: a healthy stored mark still seeds allocation and other load failures still surface', async () => {
	const backend = new MemoryAuthKeyValueStore()
	const auth = makeAuthStateFromStore(backend)
	await auth.signalStore.savePreKeyHighWater(50)
	const provider = new EngineSignalProvider(auth.signalStore)
	const bundle = await provider.ownPreKeyBundle({ oneTimeCount: 3 })
	assert.ok(
		bundle.preKeys.every((record) => record.keyId > 50),
		'allocation continued above the healthy stored mark'
	)

	// A store whose mark load fails for a NON-corruption reason
	// keeps the HB-702 wrap — only the corrupt-record code heals.
	class ThrowingMarkStore extends InMemorySignalStore {
		async loadPreKeyHighWater() {
			throw new Error('host store mark load failed (scripted)')
		}
	}
	const throwing = new EngineSignalProvider(new ThrowingMarkStore())
	await assert.rejects(() => throwing.generatePreKeys(100, 1), hasCode('signal/store-failed')) // HB-636 add.55: store-origin load failures keep their origin code
})

// ---- HB-864 / HB-890 store surface -------------------------------------------

test('HB-864/HB-890 (adapter): the auth-state signal store enumerates signed pre-key ids, session addresses and peer ids', async () => {
	const backend = new MemoryAuthKeyValueStore()
	const auth = makeAuthStateFromStore(backend)
	const provider = new EngineSignalProvider(auth.signalStore)
	await provider.identityKeyPair()
	await provider.generateSignedPreKey(7)
	assert.deepEqual(await auth.signalStore.signedPreKeyIds(), [1, 7])

	await auth.signalStore.saveSession('628111.1', await genuineSessionText())
	// HB-625 add. 8: peer identity keys are 33-byte prefixed keys.
	await auth.signalStore.savePeerIdentity('628111.1', new Uint8Array(33).fill(5))
	assert.deepEqual(await auth.signalStore.sessionAddresses(), ['628111.1'])
	assert.deepEqual(await auth.signalStore.peerIdentityIds(), ['628111.1'])
})

test('HB-890 (adapter): a reseed over the auth-state store drops the stored sessions and pins', async () => {
	const backend = new MemoryAuthKeyValueStore()
	const auth = makeAuthStateFromStore(backend)
	const storeB = auth.signalStore
	const a = new EngineSignalProvider(new InMemorySignalStore())
	const b = new EngineSignalProvider(storeB)

	const identityB = await b.identityKeyPair()
	const registrationB = await b.registrationId()
	const signedB = await b.generateSignedPreKey(1)
	const preKeysB = await b.generatePreKeys(500, 1)
	await a.processPeerBundle('628222', {
		registrationId: registrationB,
		identityKey: identityB.publicKey,
		signedPreKey: { keyId: signedB.keyId, publicKey: signedB.keyPair.publicKey, signature: signedB.signature },
		oneTimePreKey: { keyId: preKeysB[0].keyId, publicKey: preKeysB[0].keyPair.publicKey }
	})
	const hello = await a.encryptForPeer('628222', enc.encode('hello'))
	assert.equal(dec.decode(await b.decryptFromPeer('628111', hello.kind, hello.body)), 'hello')
	assert.ok(await storeB.loadSession('628111.1'), 'session exists before the reseed')
	assert.ok(await storeB.loadPeerIdentity('628111.1'), 'pin exists before the reseed')

	const donor = new EngineSignalProvider(new InMemorySignalStore())
	await b.reseedIdentity({ identity: await donor.identityKeyPair(), registrationId: await donor.registrationId() })
	assert.equal(await storeB.loadSession('628111.1'), undefined, 'the reseed dropped the session record')
	assert.equal(await storeB.loadPeerIdentity('628111.1'), undefined, 'the reseed dropped the peer pin')
})
