// Regression tests for the post-3.0.1 signal fix batch:
// HB-577 (serializeOp / identity bootstrap timeout), HB-559 facet
// (provider return values aliasing store objects), HB-550 facet
// (TOFU pin committed before session init succeeds), HB-528 facet 3
// (one-time pre-key high-water mark must survive a provider restart),
// HB-570 (explicit peer recovery surface: resetPeer), HB-338 facet
// (engine session-close logging must not print key material).
// Fully offline; two providers over separate stores, plus hostile
// store doubles (hanging, live-reference, fail-once).

import assert from 'node:assert/strict'
import test from 'node:test'
import { format } from 'node:util'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const enc = new TextEncoder()
const dec = new TextDecoder()

const A_ID = '628111'
const B_ID = '628222'

const isSignalErrorWithCode = (code) => (err) =>
	err.name === 'SignalError' && err.code === code

/** Settles to { state: 'resolved'|'rejected'|'pending', ... } within ms. */
const settleWithin = async (promise, ms) => {
	let timer
	const outcome = await Promise.race([
		promise.then(
			(value) => ({ state: 'resolved', value }),
			(err) => ({ state: 'rejected', err })
		),
		new Promise((resolve) => {
			timer = setTimeout(() => resolve({ state: 'pending' }), ms)
		})
	])
	clearTimeout(timer)
	return outcome
}

/** Builds a peer bundle for `provider` exactly as a remote peer would publish it. */
const bundleFor = async (provider, preKeyId) => {
	const identity = await provider.identityKeyPair()
	const registrationId = await provider.registrationId()
	const own = await provider.ownPreKeyBundle({ oneTimeCount: 0 })
	const bundle = {
		registrationId,
		identityKey: identity.publicKey,
		signedPreKey: {
			keyId: own.signedPreKey.keyId,
			publicKey: own.signedPreKey.keyPair.publicKey,
			signature: own.signedPreKey.signature
		}
	}
	if (preKeyId !== undefined) {
		const record = await provider.generatePreKeys(preKeyId, 1)
		bundle.oneTimePreKey = { keyId: record[0].keyId, publicKey: record[0].keyPair.publicKey }
	}
	return bundle
}

/** A store that hands out and keeps live references (allowed by the SignalStore contract). */
class LiveRefStore {
	constructor() {
		this.identity = undefined
		this.reg = undefined
		this.pre = new Map()
		this.signed = new Map()
		this.sessions = new Map()
		this.peers = new Map()
		this.sk = new Map()
	}
	async loadIdentity() { return this.identity }
	async saveIdentity(v) { this.identity = v }
	async loadRegistrationId() { return this.reg }
	async saveRegistrationId(v) { this.reg = v }
	async loadPreKey(id) { return this.pre.get(id) }
	async savePreKey(r) { this.pre.set(r.keyId, r) }
	async removePreKey(id) { this.pre.delete(id) }
	async preKeyIds() { return [...this.pre.keys()] }
	async loadSignedPreKey(id) {
		if (id !== undefined) return this.signed.get(id)
		let last
		for (const r of this.signed.values()) last = r
		return last
	}
	async saveSignedPreKey(r) { this.signed.set(r.keyId, r) }
	async loadSession(a) { return this.sessions.get(a) }
	async saveSession(a, s) { this.sessions.set(a, s) }
	async loadPeerIdentity(i) { return this.peers.get(i) }
	async savePeerIdentity(i, k) { this.peers.set(i, k) }
	async loadSenderKeyState(k) { return this.sk.get(k) }
	async saveSenderKeyState(k, s) { this.sk.set(k, s) }
}

// ---------------------------------------------------------------- HB-577

test('HB-577: a store that hangs during identity bootstrap fails with signal/lock-timeout, not a silent wedge', async () => {
	class HungStore extends InMemorySignalStore {
		async preKeyIds() {
			return new Promise(() => {})
		}
	}
	const provider = new EngineSignalProvider(new HungStore(), { operationTimeoutMs: 120 })
	const outcome = await settleWithin(provider.identityKeyPair(), 3_000)
	assert.equal(outcome.state, 'rejected')
	assert.equal(outcome.err.code, 'signal/lock-timeout')
})

test('HB-577: a store that hangs mid-chain times out the queued operation and its chain collateral', async () => {
	class HangAfterBootstrapStore extends InMemorySignalStore {
		constructor() {
			super()
			this.calls = 0
			this.armed = false
		}
		async preKeyIds() {
			this.calls += 1
			if (this.armed && this.calls > 1) return new Promise(() => {})
			return super.preKeyIds()
		}
	}
	// Pre-seed the identity through a donor: the cold
	// bootstrap mint (seed-heal) legitimately exceeds the
	// 1500ms operation budget, and the bootstrap is not
	// the wedged chain operation under test. The hang arms
	// only after seeding.
	const store = new HangAfterBootstrapStore()
	const donor = new EngineSignalProvider(store)
	await donor.ownPreKeyBundle({ oneTimeCount: 5 })
	store.calls = 0
	store.armed = true
	const provider = new EngineSignalProvider(store, { operationTimeoutMs: 1500 })
	await provider.identityKeyPair()
	const first = await settleWithin(provider.ownPreKeyBundle({ oneTimeCount: 1 }), 3_000)
	assert.equal(first.state, 'rejected')
	assert.equal(first.err.code, 'signal/lock-timeout')
	// Same 'prekeys' chain: the next caller gets the same structured
	// timeout instead of waiting behind the wedged operation forever.
	const collateral = await settleWithin(provider.generatePreKeys(900, 1), 3_000)
	assert.equal(collateral.state, 'rejected')
	assert.equal(collateral.err.code, 'signal/lock-timeout')
	// An unrelated, already-settled path is not poisoned by the wedge.
	const identity = await settleWithin(provider.identityKeyPair(), 3_000)
	assert.equal(identity.state, 'resolved')
})

// ------------------------------------------------------- HB-559 facet

test('HB-559 facet: mutating provider return values never corrupts stored key material (live-reference store)', async () => {
	const store = new LiveRefStore()
	const provider = new EngineSignalProvider(store)
	await provider.identityKeyPair()

	const recs = await provider.generatePreKeys(500, 2)
	const origPriv = recs[0].keyPair.privateKey[0]
	recs[0].keyPair.privateKey[0] ^= 0xff
	const stored1 = await store.loadPreKey(500)
	assert.equal(stored1.keyPair.privateKey[0], origPriv, 'generatePreKeys return value aliases the stored record')

	const bundle = await provider.ownPreKeyBundle({ oneTimeCount: 1 })
	const origSigPriv = bundle.signedPreKey.keyPair.privateKey[0]
	bundle.signedPreKey.keyPair.privateKey[0] ^= 0xff
	const stored2 = await store.loadSignedPreKey()
	assert.equal(stored2.keyPair.privateKey[0], origSigPriv, 'ownPreKeyBundle signedPreKey aliases the stored record')

	const pk = bundle.preKeys[0]
	const origPk = pk.keyPair.privateKey[0]
	pk.keyPair.privateKey[0] ^= 0xff
	const stored3 = await store.loadPreKey(pk.keyId)
	assert.equal(stored3.keyPair.privateKey[0], origPk, 'ownPreKeyBundle preKeys alias the stored records')

	const g1 = await provider.createGroupSession('grp-alias')
	const firstByte = g1.distributionMessage[0]
	g1.distributionMessage[0] ^= 0xff
	const g2 = await provider.createGroupSession('grp-alias')
	assert.equal(g2.distributionMessage[0], firstByte, 'createGroupSession distribution snapshot aliases the stored state')
})

// ------------------------------------------------------- HB-550 facet

test('HB-550 facet: a failed session init does not commit the TOFU pin; a later legitimate reinstall is accepted', async () => {
	class FailFirstSessionSaveStore extends InMemorySignalStore {
		constructor() {
			super()
			this.failuresLeft = 1
		}
		async saveSession(address, serialized) {
			if (this.failuresLeft > 0) {
				this.failuresLeft -= 1
				throw new Error('injected transient store failure')
			}
			return super.saveSession(address, serialized)
		}
	}
	const bobV1 = new EngineSignalProvider(new InMemorySignalStore())
	const bobV2 = new EngineSignalProvider(new InMemorySignalStore())
	const bundleV1 = await bundleFor(bobV1)
	const bundleV2 = await bundleFor(bobV2)

	const store = new FailFirstSessionSaveStore()
	const alice = new EngineSignalProvider(store)
	await alice.identityKeyPair()

	// HB-660 addendum 9: the injected failure is a store write,
	// so it classifies store-failed, not the generic init failure.
	await assert.rejects(() => alice.processPeerBundle(B_ID, bundleV1), isSignalErrorWithCode('signal/store-failed'))
	assert.equal(
		await store.loadPeerIdentity(`${B_ID}.1`),
		undefined,
		'TOFU pin was committed even though session init failed'
	)
	// The peer reinstalls before any session ever existed: the new
	// identity must be pinnable now — the failed attempt owns no pin.
	await alice.processPeerBundle(B_ID, bundleV2)
	assert.notEqual(await store.loadPeerIdentity(`${B_ID}.1`), undefined)
})

test('HB-550 facet control: after a SUCCESSFUL init the pin still fails closed against a different identity (HB-410)', async () => {
	const bob = new EngineSignalProvider(new InMemorySignalStore())
	const mallory = new EngineSignalProvider(new InMemorySignalStore())
	const alice = new EngineSignalProvider(new InMemorySignalStore())
	await alice.processPeerBundle(B_ID, await bundleFor(bob))
	const malloryBundle = await bundleFor(mallory)
	// HB-570 addendum 2: the trust refusal carries the
	// identity-changed verdict, not the generic init failure.
	await assert.rejects(
		() => alice.processPeerBundle(B_ID, malloryBundle),
		isSignalErrorWithCode('signal/identity-changed')
	)
})

// ------------------------------------------------------- HB-528 facet 3

test('HB-528 facet 3: a consumed one-time pre-key id is never re-minted after a provider restart over the same store', async () => {
	const store = new InMemorySignalStore()
	const alice = new EngineSignalProvider(store)
	await alice.identityKeyPair()
	const bundle1 = await alice.ownPreKeyBundle({ oneTimeCount: 5 })
	const ids1 = bundle1.preKeys.map((r) => r.keyId)
	const consumedId = Math.max(...ids1)

	// A peer builds a session from the bundle using the highest
	// one-time pre-key and sends a pkmsg; decrypting consumes that key.
	const bob = new EngineSignalProvider(new InMemorySignalStore())
	const consumed = bundle1.preKeys.find((r) => r.keyId === consumedId)
	const bobBundleView = {
		registrationId: await alice.registrationId(),
		identityKey: (await alice.identityKeyPair()).publicKey,
		signedPreKey: {
			keyId: bundle1.signedPreKey.keyId,
			publicKey: bundle1.signedPreKey.keyPair.publicKey,
			signature: bundle1.signedPreKey.signature
		},
		oneTimePreKey: { keyId: consumed.keyId, publicKey: consumed.keyPair.publicKey }
	}
	await bob.processPeerBundle(A_ID, bobBundleView)
	const first = await bob.encryptForPeer(A_ID, enc.encode('first after publish'))
	assert.equal(first.kind, 'pkmsg')
	assert.equal(dec.decode(await alice.decryptFromPeer(B_ID, first.kind, first.body)), 'first after publish')
	assert.equal(await store.loadPreKey(consumedId), undefined, 'control: the engine consumed the one-time pre-key')

	// Provider restart: a fresh instance over the SAME store must not
	// re-mint the consumed id with different material.
	const aliceRestarted = new EngineSignalProvider(store)
	const bundle2 = await aliceRestarted.ownPreKeyBundle({ oneTimeCount: 5 })
	const ids2 = bundle2.preKeys.map((r) => r.keyId)
	assert.ok(
		!ids2.includes(consumedId),
		`restart re-minted consumed one-time pre-key id ${consumedId}: new bundle ids ${ids2.join(',')}`
	)
	assert.ok(Math.min(...ids2) > consumedId, `new bundle ids ${ids2.join(',')} do not continue past ${consumedId}`)
})

// ---------------------------------------------------------------- HB-570

test('HB-570: resetPeer is the explicit recovery path for a reinstalled peer; everything else is preserved', async () => {
	const aliceStore = new InMemorySignalStore()
	const alice = new EngineSignalProvider(aliceStore)
	const bobV1 = new EngineSignalProvider(new InMemorySignalStore())
	await alice.processPeerBundle(B_ID, await bundleFor(bobV1, 700))
	await bobV1.processPeerBundle(A_ID, await bundleFor(alice, 700))
	const first = await bobV1.encryptForPeer(A_ID, enc.encode('before reinstall'))
	assert.equal(dec.decode(await alice.decryptFromPeer(B_ID, first.kind, first.body)), 'before reinstall')

	const aliceIdentityBefore = await alice.identityKeyPair()
	const groupBefore = await alice.createGroupSession('grp-hb570')

	// Bob reinstalls: brand-new identity. Without an explicit reset
	// the fail-closed pin still rejects the new bundle (HB-410 holds).
	const bobV2 = new EngineSignalProvider(new InMemorySignalStore())
	const bundleV2 = await bundleFor(bobV2, 700)
	await assert.rejects(() => alice.processPeerBundle(B_ID, bundleV2), isSignalErrorWithCode('signal/identity-changed'))

	assert.equal(typeof alice.resetPeer, 'function', 'provider exposes no peer recovery surface')
	await alice.resetPeer(B_ID)
	assert.equal(await aliceStore.loadPeerIdentity(`${B_ID}.1`), undefined, 'resetPeer left the TOFU pin behind')
	assert.equal(await aliceStore.loadSession(`${B_ID}.1`), undefined, 'resetPeer left the session behind')

	// After the reset the new identity pins on success and traffic flows.
	await bobV2.processPeerBundle(A_ID, await bundleFor(alice, 700))
	await alice.processPeerBundle(B_ID, bundleV2)
	const after = await bobV2.encryptForPeer(A_ID, enc.encode('after reinstall'))
	assert.equal(dec.decode(await alice.decryptFromPeer(B_ID, after.kind, after.body)), 'after reinstall')
	const reply = await alice.encryptForPeer(B_ID, enc.encode('reply after reinstall'))
	assert.equal(dec.decode(await bobV2.decryptFromPeer(A_ID, reply.kind, reply.body)), 'reply after reinstall')

	// Preserved by the reset: our own identity and group sender-key state.
	assert.deepEqual((await alice.identityKeyPair()).publicKey, aliceIdentityBefore.publicKey)
	const groupAfter = await alice.createGroupSession('grp-hb570')
	assert.equal(groupAfter.keyId, groupBefore.keyId)
	assert.deepEqual(groupAfter.distributionMessage, groupBefore.distributionMessage)

	// Resetting an unknown peer is an idempotent no-op.
	await alice.resetPeer('629999')
})

test('HB-570: resetPeer on a store without removal support fails loudly with a structured error', async () => {
	const provider = new EngineSignalProvider(new LiveRefStore())
	await provider.identityKeyPair()
	assert.equal(typeof provider.resetPeer, 'function', 'provider exposes no peer recovery surface')
	await assert.rejects(() => provider.resetPeer(B_ID), isSignalErrorWithCode('signal/reset-unsupported'))
})

// ------------------------------------------------------- HB-338 facet

test('HB-338 facet: decrypt-triggered session close prints no key material to the console', async () => {
	const alice = new EngineSignalProvider(new InMemorySignalStore())
	const bob = new EngineSignalProvider(new InMemorySignalStore())
	// Bob holds an open outgoing session to Alice.
	await bob.processPeerBundle(A_ID, await bundleFor(alice, 800))
	// Alice builds a fresh session to Bob and sends a pkmsg; Bob's
	// decrypt closes his previous open session inside the engine.
	await alice.processPeerBundle(B_ID, await bundleFor(bob, 800))
	const pk = await alice.encryptForPeer(B_ID, enc.encode('close-trigger'))
	assert.equal(pk.kind, 'pkmsg')

	const captured = []
	const originals = {}
	for (const method of ['info', 'warn', 'error', 'log']) {
		originals[method] = console[method]
		console[method] = (...args) => {
			captured.push(format(...args))
		}
	}
	let plain
	try {
		plain = await bob.decryptFromPeer(A_ID, pk.kind, pk.body)
	} finally {
		for (const method of ['info', 'warn', 'error', 'log']) {
			console[method] = originals[method]
		}
	}
	assert.equal(dec.decode(plain), 'close-trigger')
	const joined = captured.join('\n')
	assert.match(joined, /Closing session/, 'control: the decrypt really triggered the engine session-close log path')
	assert.doesNotMatch(
		joined,
		/rootKey|privKey|chainKey|ephemeralKeyPair|_chains/,
		'session-close logging leaked key material field names'
	)
})
