// fix308-b-signal.test.mjs — Batch B regression tests for release
// 3.0.8 (signal / engine-provider layer):
// - HB-890: a reseed to a DIFFERENT identity drops the stored 1:1
//   sessions and peer pins bound to the replaced key (they can
//   never decrypt again — the ratchet MAC covers both identity
//   keys); a same-identity reseed keeps them.
// - HB-873: the reseed's next signed pre-key id is range-checked
//   at the raw mint — at the top of the id space no record is
//   stored under 2^31.
// - HB-870: one-time pre-key id 0 is rejected at the provider
//   boundary (public generator + bundle validation); the engine
//   treats it as "absent", so an accepted key 0 was reusable and
//   a missing one misreported as Bad MAC.
// - HB-864: the superseded signed pre-key scan enumerates the
//   stored ids instead of probing the whole id space.
// - HB-864 add. 1: the scan yields to the event loop, so timers
//   (including the provider's own operation timeout) keep firing.
// - HB-863: a reseed whose signed pre-key mint fails rolls the
//   identity and registration id back, so a retry completes the
//   reseed instead of no-op'ing against a half-replaced store.
// - HB-619 add. 3: with no high-water slot, a restarted provider
//   refuses seed-range ids a previous life handed out through the
//   public generator.
// - HB-712 add. 3: when the engine prunes the WINNING session
//   from an over-cap record, the restore still repairs the live
//   session's collateral ratchet step.
// - HB-695 add. 5: evicting a retired-id list from the provider's
//   bounded map also evicts it from the hydration memo, so the
//   next read re-hydrates from the durable slot and a stale
//   distribution stays rejected.
//
// Harness follows the fix660add2 style: real EngineSignalProvider
// instances over InMemorySignalStore, deterministic + offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const enc = new TextEncoder()
const dec = new TextDecoder()

const A_ID = '628111'
const B_ID = '628222'
const S_ID = '628222'

const hasCode = (code) => (err) => err !== null && typeof err === 'object' && err.code === code

const signedIdByProvider = new WeakMap()
const bundleFor = async (provider, preKeyStart = 500) => {
	const identity = await provider.identityKeyPair()
	const registrationId = await provider.registrationId()
	const signedId = (signedIdByProvider.get(provider) ?? 0) + 1
	signedIdByProvider.set(provider, signedId)
	const signed = await provider.generateSignedPreKey(signedId)
	const preKeys = await provider.generatePreKeys(preKeyStart, 1)
	const first = preKeys[0]
	assert.ok(first)
	return {
		registrationId,
		identityKey: identity.publicKey,
		signedPreKey: { keyId: signed.keyId, publicKey: signed.keyPair.publicKey, signature: signed.signature },
		oneTimePreKey: { keyId: first.keyId, publicKey: first.keyPair.publicKey }
	}
}

/** Pair a -> b from b's bundle and b -> a from a's bundle. */
const pairFromBundle = async (a, b, bundle) => {
	await a.processPeerBundle(B_ID, bundle)
	await b.processPeerBundle(A_ID, await bundleFor(a, 600))
}

/** A fresh identity set from a throwaway provider, for reseeding. */
const freshSeed = async () => {
	const donor = new EngineSignalProvider(new InMemorySignalStore())
	return { identity: await donor.identityKeyPair(), registrationId: await donor.registrationId() }
}

// ---------------------------------------------------------------- HB-870

test('HB-870: generatePreKeys rejects startId 0 and a bundle with one-time pre-key id 0 is invalid', async () => {
	const a = new EngineSignalProvider(new InMemorySignalStore())
	await assert.rejects(() => a.generatePreKeys(0, 1), hasCode('signal/invalid-argument'))

	// Control: id 1 is the first legal one-time pre-key id.
	const ok = await a.generatePreKeys(1, 1)
	assert.equal(ok[0].keyId, 1)

	const b = new EngineSignalProvider(new InMemorySignalStore())
	const bundle = await bundleFor(b)
	const poisoned = { ...bundle, oneTimePreKey: { keyId: 0, publicKey: bundle.oneTimePreKey.publicKey } }
	await assert.rejects(() => a.processPeerBundle(B_ID, poisoned), hasCode('signal/invalid-bundle'))

	// Control: the untouched bundle processes fine.
	await a.processPeerBundle(B_ID, bundle)
})

// ---------------------------------------------------------------- HB-873

test('HB-873: a reseed at the top of the signed pre-key id space stores no out-of-range record', async () => {
	const store = new InMemorySignalStore()
	const b = new EngineSignalProvider(store)
	const originalIdentity = await b.identityKeyPair()
	const top = await b.generateSignedPreKey(2_147_483_647)
	assert.equal(top.keyId, 2_147_483_647)

	const seed = await freshSeed()
	await assert.rejects(() => b.reseedIdentity(seed), hasCode('signal/signed-pre-key-id-exhausted'))
	await assert.rejects(() => store.loadSignedPreKey(2_147_483_648), hasCode('signal/invalid-record'), 'no record is reachable under 2^31')

	// The failed reseed rolled back (HB-863): the original identity
	// is still current and its top-of-space record still serves.
	assert.deepEqual((await b.identityKeyPair()).publicKey, originalIdentity.publicKey)
	const bundle = await b.ownPreKeyBundle({ oneTimeCount: 1 })
	assert.equal(bundle.signedPreKey.keyId, 2_147_483_647)
})

// ---------------------------------------------------------------- HB-863

class FailSignedPreKeySaveStore extends InMemorySignalStore {
	constructor() {
		super()
		this.failSignedPreKeySave = false
	}

	async saveSignedPreKey(record) {
		if (this.failSignedPreKeySave) {
			throw new Error('host store saveSignedPreKey failed (scripted)')
		}
		return super.saveSignedPreKey(record)
	}
}

test('HB-863: a reseed whose signed pre-key mint fails rolls back, and a retry completes the reseed', async () => {
	const store = new FailSignedPreKeySaveStore()
	const b = new EngineSignalProvider(store)
	const originalIdentity = await b.identityKeyPair()
	const originalRegistrationId = await b.registrationId()
	const seed = await freshSeed()

	store.failSignedPreKeySave = true
	await assert.rejects(() => b.reseedIdentity(seed), hasCode('signal/store-failed'))

	// Rollback: the store still holds the ORIGINAL identity set, so
	// the retry below is a real reseed, not the old no-op wedge.
	const storedIdentity = await store.loadIdentity()
	assert.deepEqual(storedIdentity.publicKey, originalIdentity.publicKey)
	assert.equal(await store.loadRegistrationId(), originalRegistrationId)
	// In-process reads agree with the store (the memo was freed).
	assert.deepEqual((await b.identityKeyPair()).publicKey, originalIdentity.publicKey)

	store.failSignedPreKeySave = false
	await b.reseedIdentity(seed)
	assert.deepEqual((await b.identityKeyPair()).publicKey, seed.identity.publicKey)
	assert.equal(await b.registrationId(), seed.registrationId)

	// A fresh provider over the same store is healthy — no
	// corrupt-signed-pre-key wedge from a half-landed reseed.
	const fresh = new EngineSignalProvider(store)
	const bundle = await fresh.ownPreKeyBundle({ oneTimeCount: 1 })
	assert.equal(bundle.preKeys.length, 1)
})

// ---------------------------------------------------------------- HB-890

test('HB-890: a reseed to a different identity drops the stored 1:1 sessions and peer pins', async () => {
	const storeB = new InMemorySignalStore()
	const a = new EngineSignalProvider(new InMemorySignalStore())
	const b = new EngineSignalProvider(storeB)
	await pairFromBundle(a, b, await bundleFor(b))
	const hello = await a.encryptForPeer(B_ID, enc.encode('hello'))
	assert.equal(dec.decode(await b.decryptFromPeer(A_ID, hello.kind, hello.body)), 'hello')
	const back = await b.encryptForPeer(A_ID, enc.encode('hi'))
	assert.equal(dec.decode(await a.decryptFromPeer(B_ID, back.kind, back.body)), 'hi')
	assert.ok(await storeB.loadSession('628111.0'), 'session exists before the reseed')
	assert.ok(await storeB.loadPeerIdentity('628111.0'), 'pin exists before the reseed')

	await b.reseedIdentity(await freshSeed())
	assert.equal(await storeB.loadSession('628111.0'), undefined, 'the reseed dropped the session record')
	assert.equal(await storeB.loadPeerIdentity('628111.0'), undefined, 'the reseed dropped the peer pin')

	// Recovery: the peer resets its side (the documented HB-570
	// recovery) and a fresh bundle under the new identity
	// re-establishes working traffic in both directions — B itself
	// needs no reset, its side was swept by the reseed.
	await a.resetPeer(B_ID)
	await a.processPeerBundle(B_ID, await bundleFor(b, 700))
	const again = await a.encryptForPeer(B_ID, enc.encode('after reseed'))
	assert.equal(dec.decode(await b.decryptFromPeer(A_ID, again.kind, again.body)), 'after reseed')
	const reply = await b.encryptForPeer(A_ID, enc.encode('reply after reseed'))
	assert.equal(dec.decode(await a.decryptFromPeer(B_ID, reply.kind, reply.body)), 'reply after reseed')
})

test('HB-890 control: a reseed to the SAME identity keeps the stored sessions untouched', async () => {
	const storeB = new InMemorySignalStore()
	const a = new EngineSignalProvider(new InMemorySignalStore())
	const b = new EngineSignalProvider(storeB)
	await pairFromBundle(a, b, await bundleFor(b))
	const hello = await a.encryptForPeer(B_ID, enc.encode('hello'))
	assert.equal(dec.decode(await b.decryptFromPeer(A_ID, hello.kind, hello.body)), 'hello')
	const sessionBefore = await storeB.loadSession('628111.0')
	assert.ok(sessionBefore)

	await b.reseedIdentity({ identity: await b.identityKeyPair(), registrationId: await b.registrationId() })
	assert.equal(await storeB.loadSession('628111.0'), sessionBefore, 'the no-op reseed left the record byte-identical')
	const next = await a.encryptForPeer(B_ID, enc.encode('still alive'))
	assert.equal(dec.decode(await b.decryptFromPeer(A_ID, next.kind, next.body)), 'still alive')
})

// ---------------------------------------------------------------- HB-864

class CountingSignedPreKeyStore extends InMemorySignalStore {
	constructor() {
		super()
		this.signedPreKeyLoads = 0
	}

	async loadSignedPreKey(keyId) {
		this.signedPreKeyLoads += 1
		return super.loadSignedPreKey(keyId)
	}
}

test('HB-864: a reseed re-mints superseded signed pre-keys by enumeration, not by probing the id space', async () => {
	const store = new CountingSignedPreKeyStore()
	const b = new EngineSignalProvider(store)
	await b.identityKeyPair()
	await b.generateSignedPreKey(100)
	// Sparse store: only ids 1 and 100 exist. Probing 1..100 would
	// cost ~100 loads; enumerating costs one load per stored id.
	const before100 = await store.loadSignedPreKey(100)
	store.signedPreKeyLoads = 0
	await b.reseedIdentity(await freshSeed())
	assert.ok(store.signedPreKeyLoads <= 10, `expected enumeration-scale loads, got ${store.signedPreKeyLoads}`)

	// Both superseded ids were still re-minted under the new
	// identity (fresh key material), and a fresh provider over the
	// store is healthy.
	const after100 = await store.loadSignedPreKey(100)
	assert.notDeepEqual(after100.keyPair.publicKey, before100.keyPair.publicKey)
	const fresh = new EngineSignalProvider(store)
	await fresh.ownPreKeyBundle({ oneTimeCount: 1 })
})

test('HB-864 add.1: the superseded signed pre-key scan yields to the event loop', async () => {
	const store = new InMemorySignalStore()
	const b = new EngineSignalProvider(store)
	await b.identityKeyPair()
	// Sparse id space, the probe's shape: only ids 1 and 5000 are
	// stored, so the probing fallback walks 1..5000 — thousands of
	// sequential awaits over synchronously-resolving store reads,
	// a pure microtask loop that starves every timer pre-fix.
	await b.generateSignedPreKey(5000)
	// Hide the enumeration so the probing fallback runs the long
	// scan (a host store without the optional surface).
	store.signedPreKeyIds = undefined

	let ticks = 0
	const timer = setInterval(() => {
		ticks += 1
	}, 5)
	try {
		const seed = await freshSeed()
		await b.reseedIdentity(seed)
	} finally {
		clearInterval(timer)
	}
	assert.ok(ticks > 0, 'a timer fired while the scan was running')
})

// ---------------------------------------------------------------- HB-619 add. 3

test('HB-619 add.3: with no high-water slot, a restarted provider refuses seed-range ids a previous life handed out', async () => {
	const store = new InMemorySignalStore()
	// Hide the optional slot, as a host store that omits it would.
	store.loadPreKeyHighWater = undefined
	store.savePreKeyHighWater = undefined
	const life1 = new EngineSignalProvider(store)
	const handed = await life1.generatePreKeys(5, 5)
	assert.deepEqual(
		handed.map((record) => record.keyId),
		[5, 6, 7, 8, 9]
	)
	const handedPub7 = handed.find((record) => record.keyId === 7).keyPair.publicKey

	const life2 = new EngineSignalProvider(store)
	await assert.rejects(() => life2.generatePreKeys(5, 5), hasCode('signal/invalid-argument'))
	const stored7 = await store.loadPreKey(7)
	assert.deepEqual(stored7.keyPair.publicKey, handedPub7, 'the handed-out private key material was not overwritten')

	// Control: minting above every stored id still works.
	const fresh = await life2.generatePreKeys(31, 2)
	assert.deepEqual(
		fresh.map((record) => record.keyId),
		[31, 32]
	)
})

// ---------------------------------------------------------------- HB-712 add. 3

const delayedMessageScenario = async (rotations) => {
	const a = new EngineSignalProvider(new InMemorySignalStore())
	const b = new EngineSignalProvider(new InMemorySignalStore())
	// s1: A builds a session from B's bundle and B answers it, so
	// both sides hold the first session.
	await a.processPeerBundle(B_ID, await bundleFor(b, 500))
	const seed = await a.encryptForPeer(B_ID, enc.encode('seed-s1'))
	assert.equal(dec.decode(await b.decryptFromPeer(A_ID, seed.kind, seed.body)), 'seed-s1')
	// Each fresh bundle A processes closes its previous session
	// into the record's archive: after N rotations the record
	// holds N+1 sessions.
	for (let i = 0; i < rotations; i += 1) {
		await a.processPeerBundle(B_ID, await bundleFor(b, 1000 + i * 10))
	}
	// B never rotated: it still holds s1 and encrypts the delayed
	// message under it. A's decrypt tries the live session first
	// (a collateral ratchet step), then s1 wins.
	const delayed = await b.encryptForPeer(A_ID, enc.encode('delayed on s1'))
	assert.equal(dec.decode(await a.decryptFromPeer(B_ID, delayed.kind, delayed.body)), 'delayed on s1')
	// The live session must still work afterwards: A encrypts on
	// its current session and B decrypts.
	const live = await a.encryptForPeer(B_ID, enc.encode('live after delayed'))
	assert.equal(dec.decode(await b.decryptFromPeer(A_ID, live.kind, live.body)), 'live after delayed')
}

test('HB-712 add.3: a delayed message on the oldest session of an over-cap record still repairs the live session', async () => {
	// 40 rotations = a 41-session record, one over the engine's
	// 40-session save cap: storing the delayed decrypt prunes the
	// winning oldest session from the record, and the restore
	// used to early-return on the missing winner — leaving the
	// live session's collateral step unrepaired, so B's decrypt
	// of A's next message failed Bad MAC permanently.
	await delayedMessageScenario(40)
})

test('HB-712 add.3 control: the same flow at exactly the cap also works', async () => {
	// 39 rotations = a 40-session record: nothing is pruned, the
	// winner stays in the record, the restore runs as before.
	await delayedMessageScenario(39)
})

// ---------------------------------------------------------------- HB-695 add. 5

test('HB-695 add.5: a retired-id list evicted from the provider map is re-read from the durable slot', async () => {
	// HB-695 addendum 8: each peer chain now occupies two
	// store slots (current + fallback), so a 1,000-group
	// flood no longer fits the bundled store's sender-key
	// state cap — states would evict before retiring and the
	// flood would test the state cap instead of the retired
	// map. The flood's subject is the provider's retired-map
	// eviction, so sender-key states ride an unbounded test
	// map while the retired slots stay on the capped store.
	class FloodStore extends InMemorySignalStore {
		constructor() {
			super()
			this.states = new Map()
		}
		async loadSenderKeyState(stateKey) {
			return this.states.get(stateKey)
		}
		async saveSenderKeyState(stateKey, state) {
			this.states.set(stateKey, state)
		}
	}
	const storeR = new FloodStore()
	// A rotation is a fresh sender instance for the same sender id
	// (createGroupSession is idempotent per instance), so four
	// sender instances provide four distinct chains per group.
	// HB-695 addendum 8: an id retires permanently only at the
	// second replacement, so a retired-map entry per group now
	// takes three distributions (the third retires the first).
	const senders = [
		new EngineSignalProvider(new InMemorySignalStore()),
		new EngineSignalProvider(new InMemorySignalStore()),
		new EngineSignalProvider(new InMemorySignalStore()),
		new EngineSignalProvider(new InMemorySignalStore())
	]
	const r = new EngineSignalProvider(storeR)
	// The probe's P2 construction: the two bounded collections in
	// the provider evict in different orders (hydration order vs
	// rotation order), so the flood below must sequence hydrations
	// and rotations differently to desync them.
	// HB-849: group userparts are canonical digits.
	const GZ = '120363000000000001@g.us'
	const GK = '120363000000000002@g.us'
	const GX = '120363000000000003@g.us'
	const others = Array.from({ length: 998 }, (_, i) => `120363000000001${String(i).padStart(3, '0')}@g.us`)
	const dist = async (senderIndex, group) => (await senders[senderIndex].createGroupSession(group)).distributionMessage

	// Hydration order: Z, K, O1..O998 (a first distribution per
	// group hydrates its retired list from the slot). K's first
	// distribution bytes are kept for the stale replay at the end.
	let kFirstDistribution
	for (const group of [GZ, GK, ...others]) {
		const message = await dist(0, group)
		if (group === GK) kFirstDistribution = message
		await r.processGroupDistribution(group, S_ID, message)
	}
	// Rotation order: K first, then O1..O998, then Z. The second
	// distribution demotes each first chain to the fallback
	// slot; the third retires the first chain's id, creating
	// the retired-map entries in rotation order.
	for (const group of [GK, ...others, GZ]) {
		await r.processGroupDistribution(group, S_ID, await dist(1, group))
	}
	for (const group of [GK, ...others, GZ]) {
		await r.processGroupDistribution(group, S_ID, await dist(2, group))
	}
	// Re-rotate K: its retired slot now holds both replaced ids,
	// and the store's delete+set moves K to the end of its own
	// retired map, so the store cap will not evict K either.
	await r.processGroupDistribution(GK, S_ID, await dist(3, GK))
	const kStateKey = `peer:${GK}:${S_ID}.0`
	const kSlot = await storeR.loadRetiredSenderKeyIds(kStateKey)
	assert.equal(kSlot.length, 2, 'the durable slot holds both retired ids for K')

	// Control, memo still intact: the stale first distribution is
	// rejected, and the live chain (K's fourth) decrypts.
	await assert.rejects(() => r.processGroupDistribution(GK, S_ID, kFirstDistribution), hasCode('signal/distribution-stale'))
	const liveCiphertext = await senders[3].encryptForGroup(GK, enc.encode('live chain for K'))
	assert.equal(dec.decode(await r.decryptFromGroup(GK, S_ID, liveCiphertext)), 'live chain for K')

	// Hydrate + rotate X: hydrating X evicts Z (oldest hydrated)
	// from the memo, and noting X's retirement (its third
	// distribution, the second replacement) evicts K (oldest
	// rotated) from the provider's retired map. Pre-fix K stayed
	// in the hydration memo, so the guard consulted the emptied
	// in-memory list and never re-read the durable slot.
	await r.processGroupDistribution(GX, S_ID, await dist(0, GX))
	await r.processGroupDistribution(GX, S_ID, await dist(1, GX))
	await r.processGroupDistribution(GX, S_ID, await dist(2, GX))

	assert.deepEqual(await storeR.loadRetiredSenderKeyIds(kStateKey), kSlot, 'the durable slot still holds both retired ids')
	await assert.rejects(() => r.processGroupDistribution(GK, S_ID, kFirstDistribution), hasCode('signal/distribution-stale'))
	const afterCiphertext = await senders[3].encryptForGroup(GK, enc.encode('chain still live after the flood'))
	assert.equal(dec.decode(await r.decryptFromGroup(GK, S_ID, afterCiphertext)), 'chain still live after the flood')
})
