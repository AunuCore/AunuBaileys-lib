// Fix-All 3.0.1 regression tests for the signal layer (HB-550,
// HB-559, HB-564). Each defect test below FAILS against the pre-fix
// build and passes after the fix; the honest-path controls pass both
// ways. All tests are offline and run against the built dist output.
//
// HB-550: the engine calls the storage adapter's trust check with the
// bare peer name on the outgoing / cipher paths and with the fully
// qualified `name.device` form on the incoming pre-key path, so one
// peer used to get TWO trust-on-first-use pins and a key learned via
// one direction was not enforced in the other. The adapter now
// canonicalises the identifier to `name.device` (device default 1)
// before pinning or looking up.
//
// HB-559: the group decrypt path spliced skipped keys / advanced the
// chain IN PLACE on the object returned by loadSenderKeyState before
// decrypting, and only saved after a successful decrypt. A store that
// returns live references (which the SignalStore contract allows)
// kept those mutations even when the decrypt then failed, so the
// genuine message could never be retried. The provider now copies
// the loaded sender-key state before mutating it, on both the group
// decrypt and group encrypt paths.
//
// HB-564: a peer bundle's signed pre-key signature was only shape
// checked (64 bytes) — the engine's outgoing-session path calls the
// curve verify helper in its initialisation fast-path mode, which
// returns true without verifying. The provider now verifies the
// signature explicitly against the bundle identity key before
// building the session and rejects failures as `invalid-bundle`.

import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import test from 'node:test'

import { engine } from '../dist/esm/signal/engine-api.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const enc = new TextEncoder()
const dec = new TextDecoder()

const A_ID = '628111'
const B_ID = '628222'
const GROUP = '120363001@g.us'

const eq = (a, b) => a !== undefined && b !== undefined && a.byteLength === b.byteLength && a.every((x, i) => x === b[i])

const peerBundleFor = async (provider, bundle) => {
	const identity = await provider.identityKeyPair()
	const registrationId = await provider.registrationId()
	const oneTime = bundle.preKeys[0]
	assert.ok(oneTime)
	return {
		registrationId,
		identityKey: identity.publicKey,
		signedPreKey: {
			keyId: bundle.signedPreKey.keyId,
			publicKey: bundle.signedPreKey.keyPair.publicKey,
			signature: bundle.signedPreKey.signature
		},
		oneTimePreKey: { keyId: oneTime.keyId, publicKey: oneTime.keyPair.publicKey }
	}
}

const freshBundle = async (provider) => peerBundleFor(provider, await provider.ownPreKeyBundle({ oneTimeCount: 1 }))

/** A SignalStore whose sender-key states are handed out as live
 * references to the stored object — explicitly allowed by the
 * SignalStore contract, unlike the copying default store. */
class LiveRefStore {
	constructor() {
		this.inner = new InMemorySignalStore()
		this.liveSenderKeys = new Map()
	}
	async loadSenderKeyState(key) {
		return this.liveSenderKeys.get(key)
	}
	async saveSenderKeyState(key, state) {
		this.liveSenderKeys.set(key, state)
	}
	loadIdentity() {
		return this.inner.loadIdentity()
	}
	saveIdentity(v) {
		return this.inner.saveIdentity(v)
	}
	loadRegistrationId() {
		return this.inner.loadRegistrationId()
	}
	saveRegistrationId(v) {
		return this.inner.saveRegistrationId(v)
	}
	loadPreKey(id) {
		return this.inner.loadPreKey(id)
	}
	savePreKey(r) {
		return this.inner.savePreKey(r)
	}
	removePreKey(id) {
		return this.inner.removePreKey(id)
	}
	preKeyIds() {
		return this.inner.preKeyIds()
	}
	loadSignedPreKey(id) {
		return this.inner.loadSignedPreKey(id)
	}
	saveSignedPreKey(r) {
		return this.inner.saveSignedPreKey(r)
	}
	loadSession(a) {
		return this.inner.loadSession(a)
	}
	saveSession(a, s) {
		return this.inner.saveSession(a, s)
	}
	loadPeerIdentity(id) {
		return this.inner.loadPeerIdentity(id)
	}
	savePeerIdentity(id, k) {
		return this.inner.savePeerIdentity(id, k)
	}
}

/** Re-sign a tampered group envelope with the sender's own signing
 * key, so the result passes signature verification but cannot
 * decrypt (broken AES-CBC padding) — the HB-559 trigger shape. */
const resignTampered = (body, signingPrivateKey) => {
	const parsed = JSON.parse(dec.decode(body))
	const ct = Buffer.from(parsed.ciphertext, 'base64')
	ct[ct.length - 1] ^= 0xff
	const header = Buffer.alloc(8)
	header.writeUInt32BE(parsed.keyId, 0)
	header.writeUInt32BE(parsed.iteration, 4)
	const sig = engine.curve.calculateSignature(Buffer.from(signingPrivateKey), Buffer.concat([header, ct]))
	parsed.ciphertext = ct.toString('base64')
	parsed.signature = Buffer.from(sig).toString('base64')
	return enc.encode(JSON.stringify(parsed))
}

// ---------------------------------------------------------------- HB-550

test('HB-550: outgoing and incoming paths pin ONE canonical peer identity', async () => {
	const aliceStore = new InMemorySignalStore()
	const alice = new EngineSignalProvider(aliceStore)
	const bob = new EngineSignalProvider(new InMemorySignalStore())

	// Outgoing direction: alice builds a session from bob's bundle
	// (the engine trust-checks the bare name on this path).
	await alice.processPeerBundle(B_ID, await freshBundle(bob))
	// Incoming direction: bob sends alice a pre-key message (the
	// engine trust-checks the qualified `name.device` form here).
	await bob.processPeerBundle(A_ID, await freshBundle(alice))
	const ct = await bob.encryptForPeer(A_ID, enc.encode('hello alice'))
	const pt = await alice.decryptFromPeer(B_ID, ct.kind, ct.body)
	assert.equal(dec.decode(pt), 'hello alice')

	const bobIdentity = (await bob.identityKeyPair()).publicKey
	const barePin = await aliceStore.loadPeerIdentity(B_ID)
	const canonicalPin = await aliceStore.loadPeerIdentity(`${B_ID}.1`)
	assert.equal(barePin, undefined, 'no pin may be stored under the bare peer name')
	assert.ok(eq(canonicalPin, bobIdentity), 'the single pin lives under the canonical name.device identifier')
})

test('HB-550: a key pinned via the incoming path is enforced on the outgoing path', async () => {
	const alice = new EngineSignalProvider(new InMemorySignalStore())
	const bob = new EngineSignalProvider(new InMemorySignalStore())
	const mallory = new EngineSignalProvider(new InMemorySignalStore())

	// Alice first learns bob's identity from his incoming pre-key
	// message — this pins under the qualified form only.
	await bob.processPeerBundle(A_ID, await freshBundle(alice))
	const ct = await bob.encryptForPeer(A_ID, enc.encode('first contact'))
	await alice.decryptFromPeer(B_ID, ct.kind, ct.body)

	// A bundle for the same peer address carrying a DIFFERENT
	// identity key must now be rejected on the outgoing path too.
	// Pre-fix the outgoing trust check looked under the bare name,
	// found nothing, and pinned the impostor key as a second pin.
	const impostorBundle = await freshBundle(mallory)
	await assert.rejects(
		() => alice.processPeerBundle(B_ID, impostorBundle),
		(err) => err.name === 'SignalError',
		'a different identity key for an already-pinned peer must be rejected in both directions'
	)
})

// ---------------------------------------------------------------- HB-559

test('HB-559: a failed group decrypt does not consume a skipped message key in a live-reference store', async () => {
	const storeA = new InMemorySignalStore()
	const a = new EngineSignalProvider(storeA)
	const b = new EngineSignalProvider(new LiveRefStore())
	const { distributionMessage } = await a.createGroupSession(GROUP)
	await b.processGroupDistribution(GROUP, A_ID, distributionMessage)
	const ownState = await storeA.loadSenderKeyState(`own:${GROUP}`)
	assert.ok(ownState?.signingPrivateKey)

	const msg0 = await a.encryptForGroup(GROUP, enc.encode('hello-zero'))
	const msg1 = await a.encryptForGroup(GROUP, enc.encode('hello-one'))
	// Deliver msg1 first: msg0's key goes into the skipped set.
	assert.equal(dec.decode(await b.decryptFromGroup(GROUP, A_ID, msg1)), 'hello-one')

	// A validly signed but undecryptable copy of msg0 fails AFTER the
	// skipped key would have been spliced out of the loaded state.
	// (HB-609 addendum 28, 3.0.10: this content failure is now
	// classified signal/invalid-ciphertext, not decrypt-failed.)
	// HB-627 addendum 21 supersedes the slot-arm expectation: a
	// slot-arm MAC failure under a valid signature is the
	// corrupt-skipped-key heal verdict (the 1:1 addendum 7
	// mirror) and the slot is evicted, so a corrupt slot stops
	// failing every redelivery as a content failure. The failed
	// attempt therefore does not splice-consume the key silently
	// (this test's original hazard): it evicts deliberately,
	// under the heal verdict, and the genuine msg0 then answers
	// no-sender-key — the heal class that draws redistribution /
	// rotation, exactly like the 1:1 arm.
	await assert.rejects(
		() => b.decryptFromGroup(GROUP, A_ID, resignTampered(msg0, ownState.signingPrivateKey)),
		(err) => err.name === 'SignalError' && err.code === 'signal/corrupt-skipped-key'
	)
	await assert.rejects(
		() => b.decryptFromGroup(GROUP, A_ID, msg0),
		(err) => err.name === 'SignalError' && err.code === 'signal/no-sender-key',
		'the evicted slot answers the heal class, never a silent content failure'
	)
})

test('HB-559: a failed group decrypt does not advance the chain in a live-reference store', async () => {
	const storeA = new InMemorySignalStore()
	const a = new EngineSignalProvider(storeA)
	const b = new EngineSignalProvider(new LiveRefStore())
	const { distributionMessage } = await a.createGroupSession(GROUP)
	await b.processGroupDistribution(GROUP, A_ID, distributionMessage)
	const ownState = await storeA.loadSenderKeyState(`own:${GROUP}`)
	assert.ok(ownState?.signingPrivateKey)

	const msg0 = await a.encryptForGroup(GROUP, enc.encode('zero'))
	const msg1 = await a.encryptForGroup(GROUP, enc.encode('one'))
	const msg2 = await a.encryptForGroup(GROUP, enc.encode('two'))

	// The tampered msg2 arrives first: reaching its key would advance
	// the chain past msg0/msg1 before the decrypt throws.
	await assert.rejects(
		() => b.decryptFromGroup(GROUP, A_ID, resignTampered(msg2, ownState.signingPrivateKey)),
		(err) => err.name === 'SignalError' && err.code === 'signal/invalid-ciphertext'
	)
	// Retry with the genuine messages: all three must still decrypt.
	assert.equal(dec.decode(await b.decryptFromGroup(GROUP, A_ID, msg2)), 'two')
	assert.equal(dec.decode(await b.decryptFromGroup(GROUP, A_ID, msg0)), 'zero')
	assert.equal(dec.decode(await b.decryptFromGroup(GROUP, A_ID, msg1)), 'one')
})

test('HB-559: a failed group encrypt save does not advance the stored chain in a live-reference store', async () => {
	class FlakySaveStore extends LiveRefStore {
		constructor() {
			super()
			this.failNextSenderKeySave = false
		}
		async saveSenderKeyState(key, state) {
			if (this.failNextSenderKeySave) {
				this.failNextSenderKeySave = false
				throw new Error('simulated store failure')
			}
			return super.saveSenderKeyState(key, state)
		}
	}
	const storeA = new FlakySaveStore()
	const a = new EngineSignalProvider(storeA)
	const { distributionMessage } = await a.createGroupSession(GROUP)

	// The encrypt mutates the chain, then the save fails. With a
	// live-reference store the in-place mutation used to leak into
	// the stored state, silently burning iteration 0.
	storeA.failNextSenderKeySave = true
	await assert.rejects(() => a.encryptForGroup(GROUP, enc.encode('lost')))
	const sent = await a.encryptForGroup(GROUP, enc.encode('sent'))
	const envelope = JSON.parse(dec.decode(sent))
	assert.equal(envelope.iteration, 0, 'the failed encrypt must not consume a chain iteration')

	const b = new EngineSignalProvider(new InMemorySignalStore())
	await b.processGroupDistribution(GROUP, A_ID, distributionMessage)
	assert.equal(dec.decode(await b.decryptFromGroup(GROUP, A_ID, sent)), 'sent')
})

// ---------------------------------------------------------------- HB-564

test('HB-564: a bundle with a garbage signed pre-key signature is rejected as invalid-bundle', async () => {
	const alice = new EngineSignalProvider(new InMemorySignalStore())
	const bob = new EngineSignalProvider(new InMemorySignalStore())
	const honest = await freshBundle(bob)
	const forged = {
		...honest,
		signedPreKey: { ...honest.signedPreKey, signature: new Uint8Array(randomBytes(64)) }
	}
	await assert.rejects(
		() => alice.processPeerBundle(B_ID, forged),
		(err) => err.name === 'SignalError' && err.code === 'signal/invalid-bundle',
		'a signed pre-key signature that does not verify against the identity key must reject the bundle'
	)
})

test('HB-564: a substituted signed pre-key under the victim identity is rejected as invalid-bundle', async () => {
	const alice = new EngineSignalProvider(new InMemorySignalStore())
	const bob = new EngineSignalProvider(new InMemorySignalStore())
	const mallory = new EngineSignalProvider(new InMemorySignalStore())
	const bobBundle = await freshBundle(bob)
	const malloryBundle = await freshBundle(mallory)
	// Bob's identity key, mallory's signed + one-time pre-keys, and
	// mallory's genuine signature over her own signed pre-key: it
	// verifies against mallory's identity, NOT against bob's, so the
	// bundle must be rejected before any session is built.
	const forged = {
		registrationId: bobBundle.registrationId,
		identityKey: bobBundle.identityKey,
		signedPreKey: {
			keyId: malloryBundle.signedPreKey.keyId,
			publicKey: malloryBundle.signedPreKey.publicKey,
			signature: malloryBundle.signedPreKey.signature
		},
		oneTimePreKey: malloryBundle.oneTimePreKey
	}
	await assert.rejects(
		() => alice.processPeerBundle(B_ID, forged),
		(err) => err.name === 'SignalError' && err.code === 'signal/invalid-bundle'
	)
	// Control: the honest bundle for the same peer still works.
	await alice.processPeerBundle(B_ID, bobBundle)
	const ct = await alice.encryptForPeer(B_ID, enc.encode('hello bob'))
	const pt = await bob.decryptFromPeer(A_ID, ct.kind, ct.body)
	assert.equal(dec.decode(pt), 'hello bob')
})
