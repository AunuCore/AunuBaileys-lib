// Fix batch R2 regression tests for the signal layer (HB-612,
// HB-618, HB-619, HB-577 addendum, HB-636). Each defect test below
// FAILS against the pre-fix build and passes after the fix; the
// honest-path controls pass both ways. All tests are offline and run
// against the built dist output.
//
// HB-612/HB-618: the engine asks the trust question with a BARE peer
// name on the outgoing/cipher paths and with `name.device` on the
// incoming pre-key path. Canonicalising a bare name to `name.1`
// unconditionally (the HB-550 fix) staged every pin under device 1,
// while commit/discard keyed by the operation's `name.device`
// address — so for device != 1 the pin never became durable, a
// staged pin survived resetPeer, and device 1's pin was checked
// against device 2's key (and vice versa). The provider now hands
// the storage adapter a per-operation device hint: a bare name is
// completed with the hinted device, a suffixed identifier is used
// as-is, and staging/commit/discard all agree on `name.<device>`.
//
// HB-619: the public generatePreKeys never checked startId against
// the ids already issued through a publishing entry point, so a
// repeat call re-minted live ids with different material and
// silently overwrote the private keys an earlier bundle points at.
// It now rejects an overlapping range whose ids are still stored
// with `signal/invalid-argument`.
//
// HB-577 addendum: the identity bootstrap memo was cleared when a
// caller's wait timed out, so a retry ran a SECOND bootstrap
// concurrently; when the first attempt's delayed saveIdentity then
// landed, the store held identity A with a signed pre-key signed by
// B, and ownPreKeyBundle published the corrupt pair silently. The
// timeout now bounds only the caller's wait — later calls join the
// same in-flight attempt — and ownPreKeyBundle additionally verifies
// the stored signed pre-key's signature against the stored identity
// before publishing, failing with `signal/corrupt-signed-pre-key`.
//
// HB-636: EngineStorageAdapter.loadSession guarded JSON.parse but
// called SessionRecord.deserialize outside the guard, so a
// JSON-valid but structurally malformed record threw a raw TypeError
// from inside the engine and every operation for the peer failed
// with a misleading generic code. Deserialisation failures (and
// unusable results) now surface as `signal/corrupt-session`.

import assert from 'node:assert/strict'
import test from 'node:test'

import { engine } from '../dist/esm/signal/engine-api.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const enc = new TextEncoder()
const dec = new TextDecoder()

const A_ID = 'alice'
const B_ID = 'bob'

const eq = (a, b) => a !== undefined && b !== undefined && a.byteLength === b.byteLength && a.every((x, i) => x === b[i])

const isSignalErrorWithCode = (code) => (err) => err.name === 'SignalError' && err.code === code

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

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// ------------------------------------------------------- HB-612/618

test('HB-612: a bundle for device 5 pins durably under name.5 and nowhere else', async () => {
	const aliceStore = new InMemorySignalStore()
	const alice = new EngineSignalProvider(aliceStore)
	const bob5 = new EngineSignalProvider(new InMemorySignalStore())

	await alice.processPeerBundle(`${B_ID}.5`, await freshBundle(bob5))

	const bobIdentity = (await bob5.identityKeyPair()).publicKey
	assert.ok(
		eq(await aliceStore.loadPeerIdentity(`${B_ID}.5`), bobIdentity),
		'the pin for a device-5 peer must be durable under bob.5'
	)
	assert.equal(await aliceStore.loadPeerIdentity(`${B_ID}.1`), undefined, 'no pin may leak under bob.1')
	assert.equal(await aliceStore.loadPeerIdentity(B_ID), undefined, 'no pin may be stored under the bare name')

	// Traffic to that device works under the pinned identity.
	const ct = await alice.encryptForPeer(`${B_ID}.5`, enc.encode('for device five'))
	const pt = await bob5.decryptFromPeer(`${A_ID}.1`, ct.kind, ct.body)
	assert.equal(dec.decode(pt), 'for device five')
})

test('HB-612: resetPeer on device 5 clears the staged pin, so a reinstall succeeds in-process', async () => {
	const alice = new EngineSignalProvider(new InMemorySignalStore())
	const bobV1 = new EngineSignalProvider(new InMemorySignalStore())
	const bobV2 = new EngineSignalProvider(new InMemorySignalStore())

	await alice.processPeerBundle(`${B_ID}.5`, await freshBundle(bobV1))
	await alice.resetPeer(`${B_ID}.5`)

	// Pre-fix the staged pin (filed under bob.1) survived the reset
	// and the engine rejected the new identity until a restart.
	await alice.processPeerBundle(`${B_ID}.5`, await freshBundle(bobV2))
	const bobV2Identity = (await bobV2.identityKeyPair()).publicKey
	const ct = await alice.encryptForPeer(`${B_ID}.5`, enc.encode('after reinstall'))
	const pt = await bobV2.decryptFromPeer(`${A_ID}.1`, ct.kind, ct.body)
	assert.equal(dec.decode(pt), 'after reinstall')
	assert.ok(bobV2Identity.byteLength === 33)
})

test('HB-618: devices 1 and 2 of one peer pin independently and never cross-check', async () => {
	const aliceStore = new InMemorySignalStore()
	const alice = new EngineSignalProvider(aliceStore)
	const bob1 = new EngineSignalProvider(new InMemorySignalStore())
	const bob2 = new EngineSignalProvider(new InMemorySignalStore())

	// Pre-fix the second bundle failed: device 1's pin (staged from
	// the bare-name trust check) was compared against device 2's key.
	await alice.processPeerBundle(`${B_ID}.1`, await freshBundle(bob1))
	await alice.processPeerBundle(`${B_ID}.2`, await freshBundle(bob2))

	const id1 = (await bob1.identityKeyPair()).publicKey
	const id2 = (await bob2.identityKeyPair()).publicKey
	assert.ok(eq(await aliceStore.loadPeerIdentity(`${B_ID}.1`), id1), 'device 1 pin must be device 1 key')
	assert.ok(eq(await aliceStore.loadPeerIdentity(`${B_ID}.2`), id2), 'device 2 pin must be device 2 key')

	const ct1 = await alice.encryptForPeer(`${B_ID}.1`, enc.encode('for one'))
	assert.equal(dec.decode(await bob1.decryptFromPeer(`${A_ID}.1`, ct1.kind, ct1.body)), 'for one')
	const ct2 = await alice.encryptForPeer(`${B_ID}.2`, enc.encode('for two'))
	assert.equal(dec.decode(await bob2.decryptFromPeer(`${A_ID}.1`, ct2.kind, ct2.body)), 'for two')
})

test('HB-618: an inbound pre-key message from device 2 does not lock out device 1', async () => {
	const alice = new EngineSignalProvider(new InMemorySignalStore())
	const bob1 = new EngineSignalProvider(new InMemorySignalStore())
	const bob2 = new EngineSignalProvider(new InMemorySignalStore())

	// First contact is inbound from device 2 (the engine trust-checks
	// the qualified name.device form on this path).
	await bob2.processPeerBundle(`${A_ID}.1`, await freshBundle(alice))
	const ct = await bob2.encryptForPeer(`${A_ID}.1`, enc.encode('hello from dev2'))
	const pt = await alice.decryptFromPeer(`${B_ID}.2`, ct.kind, ct.body)
	assert.equal(dec.decode(pt), 'hello from dev2')
	const reply = await alice.encryptForPeer(`${B_ID}.2`, enc.encode('reply to dev2'))
	assert.equal(dec.decode(await bob2.decryptFromPeer(`${A_ID}.1`, reply.kind, reply.body)), 'reply to dev2')

	// Pre-fix this now failed: the device-2 contact had poisoned the
	// pin device 1 is checked against.
	await alice.processPeerBundle(`${B_ID}.1`, await freshBundle(bob1))
	const ct1 = await alice.encryptForPeer(`${B_ID}.1`, enc.encode('for one'))
	assert.equal(dec.decode(await bob1.decryptFromPeer(`${A_ID}.1`, ct1.kind, ct1.body)), 'for one')
})

test('HB-612/618 control: device 1 behaviour is unchanged (bare name pins under name.1)', async () => {
	const aliceStore = new InMemorySignalStore()
	const alice = new EngineSignalProvider(aliceStore)
	const carol = new EngineSignalProvider(new InMemorySignalStore())

	await alice.processPeerBundle('carol', await freshBundle(carol))
	const carolIdentity = (await carol.identityKeyPair()).publicKey
	assert.ok(eq(await aliceStore.loadPeerIdentity('carol.1'), carolIdentity))
	const ct = await alice.encryptForPeer('carol', enc.encode('hi carol'))
	assert.equal(dec.decode(await carol.decryptFromPeer(`${A_ID}.1`, ct.kind, ct.body)), 'hi carol')
})

// ------------------------------------------------------------ HB-619

test('HB-619: generatePreKeys refuses to re-mint live already-issued ids', async () => {
	const store = new InMemorySignalStore()
	const provider = new EngineSignalProvider(store)

	const first = await provider.generatePreKeys(1, 5)
	assert.deepEqual(
		first.map((r) => r.keyId),
		[1, 2, 3, 4, 5]
	)

	// The exact repeat call used to overwrite all five private keys
	// with fresh material, stranding any bundle already handed out.
	await assert.rejects(
		() => provider.generatePreKeys(1, 5),
		isSignalErrorWithCode('signal/invalid-argument'),
		're-minting the same range must be rejected'
	)
	// A range starting inside the issued span is rejected too.
	await assert.rejects(
		() => provider.generatePreKeys(3, 1),
		isSignalErrorWithCode('signal/invalid-argument'),
		're-minting a single already-issued id must be rejected'
	)
	// The stored records were not overwritten by the rejected calls.
	const stored3 = await store.loadPreKey(3)
	assert.ok(eq(stored3.keyPair.publicKey, first[2].keyPair.publicKey), 'id 3 must keep its original key material')

	// Continuing above the issued span works and mints fresh material.
	const six = await provider.generatePreKeys(6, 1)
	assert.equal(six[0].keyId, 6)
	assert.equal(
		eq(six[0].keyPair.publicKey, first[2].keyPair.publicKey),
		false,
		'id 6 must be independently generated material, not a copy of id 3'
	)
})

// -------------------------------------------------- HB-577 addendum

test('HB-577 addendum: a timed-out bootstrap is joined, not raced, by the retry', async () => {
	class SlowFirstSaveStore extends InMemorySignalStore {
		#first = true
		async saveIdentity(identity) {
			if (this.#first) {
				this.#first = false
				await sleep(400)
			}
			return super.saveIdentity(identity)
		}
	}
	const store = new SlowFirstSaveStore()
	const provider = new EngineSignalProvider(store, { operationTimeoutMs: 100 })

	// The first caller's wait is bounded exactly as HB-577 requires.
	await assert.rejects(() => provider.identityKeyPair(), isSignalErrorWithCode('signal/lock-timeout'))

	// The attempt is still running; later calls join it. Once it
	// settles, the provider answers from the ONE bootstrap that ran.
	let identity
	for (let i = 0; i < 10 && identity === undefined; i++) {
		try {
			identity = await provider.identityKeyPair()
		} catch (err) {
			assert.equal(err.code, 'signal/lock-timeout')
			await sleep(150)
		}
	}
	assert.ok(identity, 'the joined bootstrap never settled')

	// Give any racing attempt's delayed saveIdentity time to land:
	// pre-fix it lands at ~400ms and overwrites the second
	// bootstrap's identity, which is exactly the corruption checked
	// below — reading the store before it lands would miss it.
	await sleep(600)

	const storedIdentity = await store.loadIdentity()
	assert.ok(
		eq(storedIdentity.publicKey, identity.publicKey),
		'the stored identity must be the one the bootstrap produced — no late overwrite by a racing attempt'
	)
	const storedSpk = await store.loadSignedPreKey()
	assert.ok(storedSpk)
	const verifies = engine.curve.verifySignature(
		Buffer.from(storedIdentity.publicKey),
		Buffer.from(storedSpk.keyPair.publicKey),
		Buffer.from(storedSpk.signature)
	)
	assert.equal(verifies, true, 'the stored signed pre-key must be signed by the stored identity')

	// And the published bundle is accepted by a peer (its HB-564
	// signature gate would reject a mismatched pair).
	const bundle = await provider.ownPreKeyBundle({ oneTimeCount: 1 })
	const peer = new EngineSignalProvider(new InMemorySignalStore())
	await peer.processPeerBundle(`${A_ID}.1`, await peerBundleFor(provider, bundle))
})

test('HB-577 addendum: ownPreKeyBundle refuses a stored identity/signed-pre-key mismatch', async () => {
	const storeA = new InMemorySignalStore()
	const a = new EngineSignalProvider(storeA)
	await a.identityKeyPair()

	// The provider boots over a whole pair first: a store already
	// corrupt BEFORE boot is healed by the bootstrap itself
	// (HB-976 mints a fresh signed pre-key under the stored
	// identity), so the refusal this addendum pins is the mismatch
	// that lands AFTER boot — the corrupt end state of the race
	// arriving as a later partial write: the provider's identity
	// beside A's signed pre-key (signed by A, not by it).
	const store = new InMemorySignalStore()
	// HB-625 addendum 19: the save boundary refuses the
	// mismatched record, so the post-boot corruption lands at
	// load instead.
	let corruptSigned
	const wrapped = Object.create(store)
	wrapped.loadSignedPreKey = async (keyId) =>
		corruptSigned !== undefined && (keyId === undefined || keyId === corruptSigned.keyId)
			? corruptSigned
			: store.loadSignedPreKey(keyId)
	const provider = new EngineSignalProvider(wrapped)
	await provider.identityKeyPair()
	corruptSigned = await storeA.loadSignedPreKey()

	await assert.rejects(
		() => provider.ownPreKeyBundle({ oneTimeCount: 0 }),
		isSignalErrorWithCode('signal/corrupt-signed-pre-key'),
		'a signed pre-key that does not verify against the stored identity must not be published'
	)
})

// ------------------------------------------------------------ HB-636

/** Establish A <-> B sessions both ways; returns a fresh msg ciphertext for B. */
const establish = async (a, b) => {
	await a.processPeerBundle(`${B_ID}.1`, await freshBundle(b))
	const pk = await a.encryptForPeer(`${B_ID}.1`, enc.encode('hello-pk'))
	assert.equal(pk.kind, 'pkmsg')
	assert.equal(dec.decode(await b.decryptFromPeer(`${A_ID}.1`, pk.kind, pk.body)), 'hello-pk')
	await b.processPeerBundle(`${A_ID}.1`, await freshBundle(a))
	const q = await b.encryptForPeer(`${A_ID}.1`, enc.encode('hello-reply'))
	assert.equal(q.kind, 'pkmsg')
	assert.equal(dec.decode(await a.decryptFromPeer(`${B_ID}.1`, q.kind, q.body)), 'hello-reply')
	const m = await a.encryptForPeer(`${B_ID}.1`, enc.encode('hello-msg'))
	assert.equal(m.kind, 'msg')
	assert.equal(dec.decode(await b.decryptFromPeer(`${A_ID}.1`, m.kind, m.body)), 'hello-msg')
	const m2 = await a.encryptForPeer(`${B_ID}.1`, enc.encode('hello-msg2'))
	assert.equal(m2.kind, 'msg')
	return m2.body
}

test('HB-636: a JSON-valid but malformed session record surfaces signal/corrupt-session on every operation', async () => {
	const storeB = new InMemorySignalStore()
	// HB-625 addendum 19: the save boundary refuses malformed
	// session shapes, so the corrupt record lands at load.
	let sessionOverride
	const wrappedB = Object.create(storeB)
	wrappedB.loadSession = async (address) =>
		sessionOverride !== undefined && address === `${A_ID}.1` ? sessionOverride : storeB.loadSession(address)
	wrappedB.removeSession = async (address) => {
		if (address === `${A_ID}.1`) sessionOverride = undefined
		return storeB.removeSession(address)
	}
	const b = new EngineSignalProvider(wrappedB)
	const a = new EngineSignalProvider(new InMemorySignalStore())
	const msgBytes = await establish(a, b)

	// The probe's S2 shape: parses as JSON, but the _sessions entry
	// is structurally wrong, so record deserialisation dereferences
	// unchecked fields inside the engine.
	sessionOverride = JSON.stringify({ version: 'v1', _sessions: { dead: {} } })

	await assert.rejects(
		() => b.decryptFromPeer(`${A_ID}.1`, 'msg', msgBytes),
		isSignalErrorWithCode('signal/corrupt-session'),
		'decrypt msg must report the corrupt record, not a generic decrypt failure'
	)
	await assert.rejects(
		() => b.encryptForPeer(`${A_ID}.1`, enc.encode('reply')),
		isSignalErrorWithCode('signal/corrupt-session'),
		'encrypt must report the corrupt record, not a generic encrypt failure'
	)
	// A fresh pre-key message cannot self-heal past the corrupt
	// record either — and must say why.
	await a.processPeerBundle(`${B_ID}.1`, await freshBundle(b))
	const pk = await a.encryptForPeer(`${B_ID}.1`, enc.encode('hello-pk2'))
	assert.equal(pk.kind, 'pkmsg')
	await assert.rejects(
		() => b.decryptFromPeer(`${A_ID}.1`, 'pkmsg', pk.body),
		isSignalErrorWithCode('signal/corrupt-session'),
		'decrypt pkmsg must report the corrupt record, not a generic decrypt failure'
	)
	const bundleA2 = await freshBundle(a)
	await assert.rejects(
		() => b.processPeerBundle(`${A_ID}.1`, bundleA2),
		isSignalErrorWithCode('signal/corrupt-session'),
		'processPeerBundle must report the corrupt record, not a generic session-init failure'
	)

	// Control: invalid JSON has always produced the same code.
	sessionOverride = '{not json'
	await assert.rejects(
		() => b.decryptFromPeer(`${A_ID}.1`, 'msg', msgBytes),
		isSignalErrorWithCode('signal/corrupt-session'),
		'invalid JSON must still report signal/corrupt-session'
	)

	// Recovery: after resetPeer, a fresh bundle re-establishes the peer.
	await b.resetPeer(`${A_ID}.1`)
	await a.processPeerBundle(`${B_ID}.1`, await freshBundle(b))
	const pk2 = await a.encryptForPeer(`${B_ID}.1`, enc.encode('hello-again'))
	assert.equal(dec.decode(await b.decryptFromPeer(`${A_ID}.1`, pk2.kind, pk2.body)), 'hello-again')
})

test('HB-636 control: a healthy session roundtrip is unaffected', async () => {
	const b = new EngineSignalProvider(new InMemorySignalStore())
	const a = new EngineSignalProvider(new InMemorySignalStore())
	const msgBytes = await establish(a, b)
	assert.equal(dec.decode(await b.decryptFromPeer(`${A_ID}.1`, 'msg', msgBytes)), 'hello-msg2')
})
