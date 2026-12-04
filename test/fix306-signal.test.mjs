// FIX 3.0.6 regression tests — SIGNAL cluster (HB-799, HB-800).
//
// HB-799: seedIdentity was not serialised against the identity
// bootstrap. A seed arriving while a bootstrap was in flight hit an
// early return and was silently dropped when the bootstrap then
// failed (the retry generated a random identity instead of the
// seed), and a seed racing a bootstrap could leave the store
// holding the seeded identity with a signed pre-key signed by the
// bootstrap's random identity — a fresh provider over that store
// then failed every bundle with signal/corrupt-signed-pre-key.
// HB-800: generateSignedPreKey copied a stored signed pre-key
// record without shape validation, so a malformed record from a
// host store surfaced as a raw TypeError (no key pair) or was
// handed back as if valid (missing signature -> empty signature).

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const isSignalError = (err) => err?.name === 'SignalError' && typeof err.code === 'string'
const hasCode = (code) => (err) => isSignalError(err) && err.code === code

// A REAL key pair from a donor provider: the seed's private key
// must correspond to its public key, or a signed pre-key made with
// it can never verify (the HB-733 seed comes from loaded creds,
// which are a genuine pair).
const makeSeed = async () => {
	const donor = new EngineSignalProvider(new InMemorySignalStore())
	const identity = await donor.identityKeyPair()
	const registrationId = await donor.registrationId()
	return { identity, registrationId }
}

// Full delegation wrapper over an InMemorySignalStore: spreading a
// class instance would drop its prototype methods, so every method
// is forwarded explicitly and individual ones can be overridden.
const wrapStore = (base, overrides = {}) => ({
	loadIdentity: () => base.loadIdentity(),
	saveIdentity: (id) => base.saveIdentity(id),
	loadRegistrationId: () => base.loadRegistrationId(),
	saveRegistrationId: (id) => base.saveRegistrationId(id),
	loadPreKey: (id) => base.loadPreKey(id),
	savePreKey: (r) => base.savePreKey(r),
	removePreKey: (id) => base.removePreKey(id),
	preKeyIds: () => base.preKeyIds(),
	loadSignedPreKey: (id) => base.loadSignedPreKey(id),
	saveSignedPreKey: (r) => base.saveSignedPreKey(r),
	loadPreKeyHighWater: () => base.loadPreKeyHighWater(),
	savePreKeyHighWater: (m) => base.savePreKeyHighWater(m),
	loadSession: (a) => base.loadSession(a),
	saveSession: (a, s) => base.saveSession(a, s),
	loadPeerIdentity: (i) => base.loadPeerIdentity(i),
	savePeerIdentity: (i, k) => base.savePeerIdentity(i, k),
	removeSession: (a) => base.removeSession(a),
	removePeerIdentity: (i) => base.removePeerIdentity(i),
	loadRetiredSenderKeyIds: (k) => base.loadRetiredSenderKeyIds(k),
	saveRetiredSenderKeyIds: (k, ids) => base.saveRetiredSenderKeyIds(k, ids),
	loadSenderKeyState: (k) => base.loadSenderKeyState(k),
	saveSenderKeyState: (k, s) => base.saveSenderKeyState(k, s),
	...overrides
})

// ---- HB-799 -----------------------------------------------------------------

test('HB-799 A: a seed arriving during an in-flight bootstrap that FAILS still lands; the retry uses the seed', async () => {
	const seed = await makeSeed()
	const base = new InMemorySignalStore()
	let saveCalls = 0
	const store = wrapStore(base, {
		// Slow loads keep the bootstrap in flight while the seed is
		// issued; the first saveIdentity (the bootstrap's) fails.
		loadIdentity: async () => {
			await sleep(200)
			return base.loadIdentity()
		},
		saveIdentity: async (id) => {
			saveCalls += 1
			if (saveCalls === 1) throw new Error('store saveIdentity boom (first attempt)')
			return base.saveIdentity(id)
		}
	})
	const provider = new EngineSignalProvider(store, { operationTimeoutMs: 5000 })
	const boot = provider.identityKeyPair().then(
		() => null,
		(err) => err
	)
	await sleep(10) // bootstrap in flight; its saveIdentity will fail
	await provider.seedIdentity(seed) // must resolve, and the seed must land
	const bootErr = await boot
	assert.ok(hasCode('signal/identity-failed')(bootErr), `bootstrap error: ${bootErr}`)
	const pair = await provider.identityKeyPair()
	assert.deepEqual(Buffer.from(pair.publicKey), Buffer.from(seed.identity.publicKey))
	const stored = await base.loadIdentity()
	assert.ok(stored)
	assert.deepEqual(Buffer.from(stored.publicKey), Buffer.from(seed.identity.publicKey))
	assert.equal(await base.loadRegistrationId(), seed.registrationId)
})

test('HB-799 B: a seed racing a bootstrap converges on ONE identity; a fresh provider over the store builds a bundle', async () => {
	const seed = await makeSeed()
	const base = new InMemorySignalStore()
	const seedPubHex = Buffer.from(seed.identity.publicKey).toString('hex')
	const store = wrapStore(base, {
		loadIdentity: async () => {
			await sleep(100) // window: under the old code both readers saw an empty store
			return base.loadIdentity()
		},
		saveIdentity: async (id) => {
			// Force the interleaving that broke the old code: the
			// seed's save lands AFTER a racing bootstrap's save.
			if (Buffer.from(id.publicKey).toString('hex') === seedPubHex) await sleep(150)
			return base.saveIdentity(id)
		}
	})
	const provider = new EngineSignalProvider(store, { operationTimeoutMs: 5000 })
	const seedP = provider.seedIdentity(seed)
	await sleep(10) // seed is inside its loadIdentity; the bootstrap starts now
	const pair = await provider.identityKeyPair()
	await seedP
	const stored = await base.loadIdentity()
	assert.ok(stored)
	assert.deepEqual(Buffer.from(pair.publicKey), Buffer.from(stored.publicKey))
	assert.deepEqual(Buffer.from(stored.publicKey), Buffer.from(seed.identity.publicKey))
	// A fresh provider over the same store: the stored signed
	// pre-key must verify against the stored identity (the old code
	// failed here with signal/corrupt-signed-pre-key, persistently).
	const fresh = new EngineSignalProvider(store, { operationTimeoutMs: 5000 })
	const bundle = await fresh.ownPreKeyBundle({ oneTimeCount: 0 })
	assert.equal(bundle.signedPreKey.signature.byteLength, 64)
	const freshPair = await fresh.identityKeyPair()
	assert.deepEqual(Buffer.from(freshPair.publicKey), Buffer.from(seed.identity.publicKey))
})

test('HB-799 control: seeding an empty store writes the seed; seeding over an existing identity is a no-op', async () => {
	const seed = await makeSeed()
	const store = new InMemorySignalStore()
	const provider = new EngineSignalProvider(store)
	await provider.seedIdentity(seed)
	const pair = await provider.identityKeyPair()
	assert.deepEqual(Buffer.from(pair.publicKey), Buffer.from(seed.identity.publicKey))
	assert.equal(await provider.registrationId(), seed.registrationId)
	const other = await makeSeed()
	await provider.seedIdentity(other) // identity already bootstrapped: no-op, no error
	const pair2 = await provider.identityKeyPair()
	assert.deepEqual(Buffer.from(pair2.publicKey), Buffer.from(seed.identity.publicKey))
	assert.equal(await store.loadRegistrationId(), seed.registrationId)
})

test('HB-799 control: a malformed seed is rejected up front and writes nothing', async () => {
	const store = new InMemorySignalStore()
	const provider = new EngineSignalProvider(store)
	const bad = { identity: { publicKey: new Uint8Array(10), privateKey: new Uint8Array(32) }, registrationId: 7 }
	await assert.rejects(() => provider.seedIdentity(bad), hasCode('signal/corrupt-identity'))
	assert.equal(await store.loadIdentity(), undefined)
})

// ---- HB-800 -----------------------------------------------------------------

test('HB-800 C0: a healthy stored signed pre-key is returned unchanged and idempotently', async () => {
	const provider = new EngineSignalProvider(new InMemorySignalStore(), { operationTimeoutMs: 5000 })
	const rec = await provider.generateSignedPreKey(5)
	assert.equal(rec.keyId, 5)
	assert.equal(rec.signature.byteLength, 64)
	const again = await provider.generateSignedPreKey(5)
	assert.equal(again.keyId, 5)
	assert.deepEqual(Buffer.from(again.signature), Buffer.from(rec.signature))
	assert.deepEqual(Buffer.from(again.keyPair.publicKey), Buffer.from(rec.keyPair.publicKey))
})

test('HB-800 C1: a stored record without a key pair rejects with signal/corrupt-signed-pre-key, not a raw TypeError', async () => {
	const base = new InMemorySignalStore()
	const store = wrapStore(base, {
		loadSignedPreKey: async (id) => (id === 5 ? { keyId: 5 } : base.loadSignedPreKey(id))
	})
	const provider = new EngineSignalProvider(store, { operationTimeoutMs: 5000 })
	await assert.rejects(
		() => provider.generateSignedPreKey(5),
		(err) => hasCode('signal/corrupt-signed-pre-key')(err) && !(err instanceof TypeError)
	)
})

test('HB-800 C3: a stored record without a signature rejects with signal/corrupt-signed-pre-key instead of resolving empty', async () => {
	const base = new InMemorySignalStore()
	const seeder = new EngineSignalProvider(base, { operationTimeoutMs: 5000 })
	await seeder.generateSignedPreKey(5) // healthy record 5 in the base store
	const store = wrapStore(base, {
		loadSignedPreKey: async (id) => {
			if (id !== 5) return base.loadSignedPreKey(id)
			const good = await base.loadSignedPreKey(5)
			const { signature, ...rest } = good
			return rest
		}
	})
	const provider = new EngineSignalProvider(store, { operationTimeoutMs: 5000 })
	await assert.rejects(() => provider.generateSignedPreKey(5), hasCode('signal/corrupt-signed-pre-key'))
})

test('HB-800 C4: the engine decrypt path with a malformed stored signed pre-key reports the corrupt record (signal/corrupt-signed-pre-key)', async () => {
	const baseB = new InMemorySignalStore()
	const storeB = wrapStore(baseB, {
		loadSignedPreKey: async (id) => (id === undefined ? baseB.loadSignedPreKey() : { keyId: id })
	})
	const providerB = new EngineSignalProvider(storeB, { operationTimeoutMs: 5000 })
	const providerA = new EngineSignalProvider(new InMemorySignalStore(), { operationTimeoutMs: 5000 })
	const bundleB = await providerB.ownPreKeyBundle({ oneTimeCount: 1 })
	const first = bundleB.preKeys[0]
	assert.ok(first)
	const peerBundle = {
		registrationId: await providerB.registrationId(),
		identityKey: (await providerB.identityKeyPair()).publicKey,
		signedPreKey: {
			keyId: bundleB.signedPreKey.keyId,
			publicKey: bundleB.signedPreKey.keyPair.publicKey,
			signature: bundleB.signedPreKey.signature
		},
		oneTimePreKey: { keyId: first.keyId, publicKey: first.keyPair.publicKey }
	}
	await providerA.processPeerBundle('bob.1', peerBundle)
	const cipher = await providerA.encryptForPeer('bob.1', new TextEncoder().encode('hello C4'))
	// HB-800 addendum 1 (3.0.7 Batch B): the adapter load now runs
	// the shared shape guard, so the malformed record is diagnosed
	// as corrupt instead of being folded into a misleading
	// signal/decrypt-failed by the raw TypeError it used to cause.
	await assert.rejects(
		() => providerB.decryptFromPeer('alice.1', cipher.kind, cipher.body),
		hasCode('signal/corrupt-signed-pre-key')
	)
})
