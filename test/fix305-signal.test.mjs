// FIX 3.0.5 regression tests — SIGNAL cluster.
//
// Covers: HB-570 addendum (resetPeer removal order is fail-safe),
// HB-619 addendum 2 (re-mint guard when the store has no high-water
// slot), HB-625 addendum 4 (saveSenderKeyState stateKey guard),
// HB-695 addendum 1 (retired-id check when the stored state is
// gone), HB-695 addendum 2 (retired ids persist across a provider
// restart), HB-751 + addendum (sender-key iteration ceiling),
// HB-773 / HB-774 (constructor options guards).

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const enc = new TextEncoder()
const dec = new TextDecoder()

const A_ID = '628111'
const B_ID = '628222'
const GROUP = '120363001@g.us'
const MAX_KEY_ID = 2147483647

const isSignalError = (err) => err.name === 'SignalError' && typeof err.code === 'string' && err.code.startsWith('signal/')
const hasCode = (code) => (err) => isSignalError(err) && err.code === code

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

const pairedPeers = async (storeA = new InMemorySignalStore(), storeB = new InMemorySignalStore()) => {
	const a = new EngineSignalProvider(storeA)
	const b = new EngineSignalProvider(storeB)
	await a.processPeerBundle(B_ID, await bundleFor(b))
	await b.processPeerBundle(A_ID, await bundleFor(a, 600))
	return { a, b, storeA, storeB }
}

const encodeDistribution = (state) =>
	enc.encode(
		JSON.stringify({
			v: 1,
			keyId: state.keyId,
			iteration: state.iteration,
			chainKey: Buffer.from(state.chainKey).toString('base64'),
			signingPublicKey: Buffer.from(state.signingPublicKey).toString('base64')
		})
	)

/** Two sender chains for one group: `first` (K1) and its rotation `second` (K2). */
const rotatedSenders = async () => {
	const first = new EngineSignalProvider()
	const dist1 = await first.createGroupSession(GROUP)
	const second = new EngineSignalProvider()
	const dist2 = await second.createGroupSession(GROUP)
	assert.notEqual(dist2.keyId, dist1.keyId)
	return { first, second, dist1, dist2 }
}

// ---------------------------------------------------------------- HB-773

test('HB-773: EngineSignalProvider constructor rejects null options with a structured error', () => {
	assert.throws(() => new EngineSignalProvider(undefined, null), hasCode('signal/invalid-argument'))
	assert.throws(() => new EngineSignalProvider(undefined, 123), hasCode('signal/invalid-argument'))
	assert.throws(() => new EngineSignalProvider(undefined, 'opts'), hasCode('signal/invalid-argument'))
	// Controls: omitted / empty / valid options construct normally.
	assert.ok(new EngineSignalProvider())
	assert.ok(new EngineSignalProvider(undefined, {}))
	assert.ok(new EngineSignalProvider(undefined, { operationTimeoutMs: 5_000 }))
})

// ---------------------------------------------------------------- HB-774

test('HB-774: InMemorySignalStore constructor rejects null options with a structured error', () => {
	assert.throws(
		() => new InMemorySignalStore(null),
		(err) => err.name === 'ConfigError' && err.code === 'config/invalid-options'
	)
	assert.throws(
		() => new InMemorySignalStore(42),
		(err) => err.name === 'ConfigError' && err.code === 'config/invalid-options'
	)
	// Controls: omitted options construct, and the pre-existing
	// onEvict shape guard still fires its own code.
	assert.ok(new InMemorySignalStore())
	assert.throws(
		() => new InMemorySignalStore({ onEvict: 'x' }),
		(err) => err.name === 'ConfigError' && err.code === 'config/invalid-eviction-hook'
	)
})

// ---------------------------------------------------------------- HB-625 add.4

test('HB-625 add.4: InMemorySignalStore.saveSenderKeyState rejects a non-string or empty stateKey', async () => {
	const store = new InMemorySignalStore()
	const state = {
		keyId: 1,
		iteration: 0,
		chainKey: new Uint8Array(32).fill(3),
		signingPublicKey: new Uint8Array(33).fill(5),
		skippedMessageKeys: []
	}
	await assert.rejects(() => store.saveSenderKeyState('', state), hasCode('signal/invalid-record'))
	await assert.rejects(() => store.saveSenderKeyState(123, state), hasCode('signal/invalid-record'))
	await assert.rejects(() => store.saveSenderKeyState(null, state), hasCode('signal/invalid-record'))
	// Nothing was silently stored under a key no engine path can find;
	// the empty-key load refuses structured like the save.
	await assert.rejects(() => store.loadSenderKeyState(''), hasCode('signal/invalid-record'))
	assert.equal(await store.loadSenderKeyState('123'), undefined)
	// Control: a real state key saves and loads back.
	await store.saveSenderKeyState('g1', state)
	const loaded = await store.loadSenderKeyState('g1')
	assert.equal(loaded.keyId, 1)
})

// ---------------------------------------------------------------- HB-570 addendum

test('HB-570 addendum 3: a failing session removal restores the pin, so a half-failed reset leaves no half-reset peer', async () => {
	class FailOnceStore extends InMemorySignalStore {
		constructor() {
			super()
			this.failRemoveSession = false
			this.failRemovePeerIdentity = false
		}
		async removeSession(address) {
			if (this.failRemoveSession) {
				this.failRemoveSession = false
				throw new Error('boom-remove-session')
			}
			return super.removeSession(address)
		}
		async removePeerIdentity(identifier) {
			if (this.failRemovePeerIdentity) {
				this.failRemovePeerIdentity = false
				throw new Error('boom-remove-pin')
			}
			return super.removePeerIdentity(identifier)
		}
	}
	const storeA = new FailOnceStore()
	const { a, b } = await pairedPeers(storeA)
	// Establish the session + TOFU pin on A's side with a round trip.
	const hello = await a.encryptForPeer(B_ID, enc.encode('hello'))
	assert.equal(dec.decode(await b.decryptFromPeer(A_ID, hello.kind, hello.body)), 'hello')
	const back = await b.encryptForPeer(A_ID, enc.encode('hi'))
	assert.equal(dec.decode(await a.decryptFromPeer(B_ID, back.kind, back.body)), 'hi')
	assert.ok(await storeA.loadSession(`${B_ID}.0`))
	const originalPin = await storeA.loadPeerIdentity(`${B_ID}.0`)
	assert.ok(originalPin)

	// The SECOND removal (session) fails: the pin removal is
	// rolled back and the session is untouched — pin and session
	// stay consistent, so ordinary traffic cannot silently
	// re-pin the dead session's identity (HB-570 addendum 3;
	// supersedes the pin-first-only order this test originally
	// pinned).
	storeA.failRemoveSession = true
	await assert.rejects(() => a.resetPeer(B_ID), hasCode('signal/reset-failed'))
	assert.deepEqual(await storeA.loadPeerIdentity(`${B_ID}.0`), originalPin, 'pin was not restored after the failed session removal')
	assert.ok(await storeA.loadSession(`${B_ID}.0`), 'session was removed before the pin')

	// A retry with a healthy store completes the reset.
	await a.resetPeer(B_ID)
	assert.equal(await storeA.loadSession(`${B_ID}.0`), undefined)
	assert.equal(await storeA.loadPeerIdentity(`${B_ID}.0`), undefined)
})

test('HB-570 addendum: resetPeer failing on the pin removal changes nothing', async () => {
	class FailPinStore extends InMemorySignalStore {
		constructor() {
			super()
			this.failRemovePeerIdentity = false
		}
		async removePeerIdentity(identifier) {
			if (this.failRemovePeerIdentity) {
				this.failRemovePeerIdentity = false
				throw new Error('boom-remove-pin')
			}
			return super.removePeerIdentity(identifier)
		}
	}
	const storeA = new FailPinStore()
	const { a, b } = await pairedPeers(storeA)
	const hello = await a.encryptForPeer(B_ID, enc.encode('hello'))
	assert.equal(dec.decode(await b.decryptFromPeer(A_ID, hello.kind, hello.body)), 'hello')
	const back = await b.encryptForPeer(A_ID, enc.encode('hi'))
	assert.equal(dec.decode(await a.decryptFromPeer(B_ID, back.kind, back.body)), 'hi')

	storeA.failRemovePeerIdentity = true
	await assert.rejects(() => a.resetPeer(B_ID), hasCode('signal/reset-failed'))
	// Fail-safe: both records are exactly as they were before the call.
	assert.ok(await storeA.loadSession(`${B_ID}.0`), 'session changed although the pin removal failed')
	assert.ok(await storeA.loadPeerIdentity(`${B_ID}.0`), 'pin changed although its removal failed')
})

// ---------------------------------------------------------------- HB-619 add.2

test('HB-619 add.2: with no high-water slot in the store, a restarted provider still refuses to re-mint published ids', async () => {
	const store = new InMemorySignalStore()
	// Hide the optional slot, as a host store that omits it would.
	store.loadPreKeyHighWater = undefined
	store.savePreKeyHighWater = undefined
	const first = new EngineSignalProvider(store)
	const bundle = await first.ownPreKeyBundle({ oneTimeCount: 10 })
	const publishedId = bundle.preKeys[0].keyId
	assert.ok(publishedId > 30, 'bundle ids must sit above the bootstrap seed range for this probe')
	const before = await store.loadPreKey(publishedId)

	const restarted = new EngineSignalProvider(store)
	await assert.rejects(() => restarted.generatePreKeys(publishedId, 5), hasCode('signal/invalid-argument'))
	const after = await store.loadPreKey(publishedId)
	assert.deepEqual(after.keyPair.publicKey, before.keyPair.publicKey, 'published private key material was overwritten')

	// Control: minting strictly above every published id still works.
	const fresh = await restarted.generatePreKeys(publishedId + 10, 2)
	assert.equal(fresh.length, 2)
})

// ---------------------------------------------------------------- HB-695 add.1

test('HB-695 add.1: a retired distribution is rejected even when the stored sender-key state is gone', async () => {
	class EvictingStore extends InMemorySignalStore {
		constructor() {
			super()
			this.dropPeerStates = false
		}
		async loadSenderKeyState(stateKey) {
			// HB-695 addendum 8: a peer chain lives in two slots
			// (current + fallback); an eviction that models the
			// state being gone must hide both.
			if (this.dropPeerStates && (stateKey.startsWith('peer:') || stateKey.startsWith('peer-previous:'))) return undefined
			return super.loadSenderKeyState(stateKey)
		}
	}
	const receiverStore = new EvictingStore()
	const receiver = new EngineSignalProvider(receiverStore)
	const { first, second, dist1, dist2 } = await rotatedSenders()
	const third = new EngineSignalProvider()
	const dist3 = await third.createGroupSession(GROUP)
	await receiver.processGroupDistribution(GROUP, A_ID, dist1.distributionMessage)
	await receiver.processGroupDistribution(GROUP, A_ID, dist2.distributionMessage)
	// HB-695 addendum 8: K1 retires permanently only at the
	// second replacement (K2 demotes it to the fallback slot,
	// K3 pushes it out) — the third distribution is what
	// makes K1 a retired id the guard below can speak for.
	await receiver.processGroupDistribution(GROUP, A_ID, dist3.distributionMessage)
	const live = await third.encryptForGroup(GROUP, enc.encode('under k3'))
	assert.equal(dec.decode(await receiver.decryptFromGroup(GROUP, A_ID, live)), 'under k3')

	// The (group, sender) state is evicted at the store cap while
	// the provider lives on; the delayed K1 backlog copy arrives.
	receiverStore.dropPeerStates = true
	await assert.rejects(
		() => receiver.processGroupDistribution(GROUP, A_ID, dist1.distributionMessage),
		hasCode('signal/distribution-stale')
	)
	// The live chain is unharmed once the state is visible again.
	receiverStore.dropPeerStates = false
	const after = await third.encryptForGroup(GROUP, enc.encode('still k3'))
	assert.equal(dec.decode(await receiver.decryptFromGroup(GROUP, A_ID, after)), 'still k3')
	void first
	void second
})

// ---------------------------------------------------------------- HB-695 add.2

test('HB-695 add.2: retired sender-key ids survive a provider restart over the same store', async () => {
	const receiverStore = new InMemorySignalStore()
	const receiver = new EngineSignalProvider(receiverStore)
	const { first, second, dist1, dist2 } = await rotatedSenders()
	const third = new EngineSignalProvider()
	const dist3 = await third.createGroupSession(GROUP)
	await receiver.processGroupDistribution(GROUP, A_ID, dist1.distributionMessage)
	await receiver.processGroupDistribution(GROUP, A_ID, dist2.distributionMessage)
	// HB-695 addendum 8: the first replacement only demotes
	// K1 to the fallback slot; the second replacement is
	// what retires it into the persisted list.
	await receiver.processGroupDistribution(GROUP, A_ID, dist3.distributionMessage)

	// The retired list was persisted through the store slot.
	const stateKey = `peer:${GROUP}:${A_ID}.0`
	const persisted = await receiverStore.loadRetiredSenderKeyIds(stateKey)
	assert.deepEqual(persisted, [dist1.keyId])

	// A restarted provider over the same store still rejects the
	// stale K1 backlog copy — and does NOT retire the live K2 id
	// in its place (the self-sealing wedge).
	const restarted = new EngineSignalProvider(receiverStore)
	await assert.rejects(
		() => restarted.processGroupDistribution(GROUP, A_ID, dist1.distributionMessage),
		hasCode('signal/distribution-stale')
	)
	// The live chain's own re-delivery is accepted and decrypts.
	await restarted.processGroupDistribution(GROUP, A_ID, dist2.distributionMessage)
	const body = await second.encryptForGroup(GROUP, enc.encode('under k2'))
	assert.equal(dec.decode(await restarted.decryptFromGroup(GROUP, A_ID, body)), 'under k2')
})

// ---------------------------------------------------------------- HB-751

test('HB-751: a distribution at iteration MAX_KEY_ID is rejected instead of bricking the chain', async () => {
	const senderStore = new InMemorySignalStore()
	const sender = new EngineSignalProvider(senderStore)
	const dist = await sender.createGroupSession(GROUP)
	const ownState = await senderStore.loadSenderKeyState(`own:${GROUP}`)
	const receiver = new EngineSignalProvider()
	await assert.rejects(
		() => receiver.processGroupDistribution(GROUP, A_ID, encodeDistribution({ ...ownState, iteration: MAX_KEY_ID })),
		hasCode('signal/invalid-distribution')
	)
	// Control: one below the ceiling used to be accepted as a usable
	// chain head — HB-751 addendum 3 proved it is not (a chain parked
	// there bricks every legitimate message, and the genuine
	// re-distribution is stale), so the fresh arm now refuses the
	// same ceiling window the rotation arm refuses.
	await assert.rejects(
		() => receiver.processGroupDistribution(GROUP, A_ID, encodeDistribution({ ...ownState, iteration: MAX_KEY_ID - 1 })),
		hasCode('signal/invalid-distribution')
	)
	assert.ok(dist.keyId)
})

test('HB-751: a group envelope at iteration MAX_KEY_ID is rejected at decode', async () => {
	const { receiver, dist } = await (async () => {
		const sender = new EngineSignalProvider()
		const d = await sender.createGroupSession(GROUP)
		const r = new EngineSignalProvider()
		await r.processGroupDistribution(GROUP, A_ID, d.distributionMessage)
		return { receiver: r, dist: d }
	})()
	const envelope = enc.encode(
		JSON.stringify({
			v: 1,
			keyId: dist.keyId,
			iteration: MAX_KEY_ID,
			ciphertext: Buffer.from(new Uint8Array(16).fill(1)).toString('base64'),
			signature: Buffer.from(new Uint8Array(64).fill(2)).toString('base64')
		})
	)
	await assert.rejects(() => receiver.decryptFromGroup(GROUP, A_ID, envelope), hasCode('signal/invalid-ciphertext'))
})

// ---------------------------------------------------------------- HB-784

test('HB-784: a null store refuses at construction with a structured SignalError, never a raw TypeError', async () => {
	// HB-975 addendum 53: required store slots are validated
	// at construction, so resetPeer never sees a null store.
	assert.throws(
		() => new EngineSignalProvider(null),
		(err) => !(err instanceof TypeError) && hasCode('signal/invalid-argument')(err)
	)
	// Control: a provider over a real store resets (an unknown peer
	// is a no-op removal) instead of rejecting.
	const healthy = new EngineSignalProvider(new InMemorySignalStore())
	await healthy.resetPeer(A_ID)
})

// ---------------------------------------------------------------- HB-702 add.3

test('HB-702 add.3: a null store refuses at construction with a structured SignalError, never a raw TypeError', async () => {
	const sender = new EngineSignalProvider()
	const dist = await sender.createGroupSession(GROUP)
	const envelope = await sender.encryptForGroup(GROUP, enc.encode('group secret'))

	// HB-975 addendum 53: construction refuses the null store
	// before any group path can run.
	assert.throws(
		() => new EngineSignalProvider(null),
		(err) => !(err instanceof TypeError) && hasCode('signal/invalid-argument')(err)
	)

	// Control: the same calls over a working store succeed end to end.
	const receiver = new EngineSignalProvider(new InMemorySignalStore())
	await receiver.processGroupDistribution(GROUP, A_ID, dist.distributionMessage)
	assert.equal(dec.decode(await receiver.decryptFromGroup(GROUP, A_ID, envelope)), 'group secret')
	const own = new EngineSignalProvider(new InMemorySignalStore())
	await own.createGroupSession(GROUP)
	assert.ok((await own.encryptForGroup(GROUP, enc.encode('group secret'))).byteLength > 0)
})

test('HB-702 add.3: a store whose sender-key load throws surfaces signal/store-failed on the group paths', async () => {
	class ThrowingLoadStore extends InMemorySignalStore {
		async loadSenderKeyState() {
			throw new Error('boom-load-sender-key')
		}
	}
	const sender = new EngineSignalProvider()
	const dist = await sender.createGroupSession(GROUP)
	const provider = new EngineSignalProvider(new ThrowingLoadStore())
	await assert.rejects(() => provider.encryptForGroup(GROUP, enc.encode('x')), hasCode('signal/store-failed'))
	await assert.rejects(
		() => provider.processGroupDistribution(GROUP, A_ID, dist.distributionMessage),
		hasCode('signal/store-failed')
	)
})

// ---------------------------------------------------------------- HB-751 addendum

test('HB-751 addendum: a rotation distribution landing in the brick window is rejected', async () => {
	const receiver = new EngineSignalProvider()
	const { first, second, dist1, dist2 } = await rotatedSenders()
	await receiver.processGroupDistribution(GROUP, A_ID, dist1.distributionMessage)
	const m0 = await first.encryptForGroup(GROUP, enc.encode('m0'))
	assert.equal(dec.decode(await receiver.decryptFromGroup(GROUP, A_ID, m0)), 'm0')

	// Rotation whose counter sits at MAX-2: three ordinary decrypts
	// would walk the stored chain to MAX+1 and brick it permanently.
	// Built from the real second chain so its signing key is
	// genuine; only the iteration is forged.
	const parsed = JSON.parse(dec.decode(dist2.distributionMessage))
	parsed.iteration = MAX_KEY_ID - 2
	await assert.rejects(
		() => receiver.processGroupDistribution(GROUP, A_ID, enc.encode(JSON.stringify(parsed))),
		hasCode('signal/invalid-distribution')
	)
	// The live K1 chain is untouched by the refused rotation.
	const m1 = await first.encryptForGroup(GROUP, enc.encode('m1'))
	assert.equal(dec.decode(await receiver.decryptFromGroup(GROUP, A_ID, m1)), 'm1')

	// Control: an ordinary rotation (iteration 0) is accepted.
	await receiver.processGroupDistribution(GROUP, A_ID, dist2.distributionMessage)
	const under2 = await second.encryptForGroup(GROUP, enc.encode('under k2'))
	assert.equal(dec.decode(await receiver.decryptFromGroup(GROUP, A_ID, under2)), 'under k2')
})
