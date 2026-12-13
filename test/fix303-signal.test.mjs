// FIX 3.0.3 regression tests — SIGNAL cluster.
//
// Covers: HB-660 (pin-commit failure must not lose a decrypted
// plaintext), HB-668/HB-708 + HB-619 add.1 + HB-625 add.3 (pre-key
// re-mint guard family), HB-517 add.1/add.2 + HB-647 (sender-key
// distribution chain consistency), HB-675 + add.1 (skipped-key
// carry-over on distribution re-delivery), HB-693 (hung hinted op
// must not wedge all 1:1 traffic), HB-695 (retired sender-key id),
// HB-702 (high-water store failures wrapped as SignalError),
// HB-712 (stale archived-session message must not corrupt the open
// session).

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const enc = new TextEncoder()
const dec = new TextDecoder()

const A_ID = '628111'
const B_ID = '628222'
const GROUP = '120363001@g.us'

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

const pairedPeers = async (storeB = new InMemorySignalStore()) => {
	const a = new EngineSignalProvider()
	const b = new EngineSignalProvider(storeB)
	await a.processPeerBundle(B_ID, await bundleFor(b))
	await b.processPeerBundle(A_ID, await bundleFor(a, 600))
	return { a, b }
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

/** Sender + receiver with the receiver holding the sender's iteration-0 distribution. */
const groupPair = async () => {
	const senderStore = new InMemorySignalStore()
	const sender = new EngineSignalProvider(senderStore)
	const receiver = new EngineSignalProvider()
	const dist = await sender.createGroupSession(GROUP)
	await receiver.processGroupDistribution(GROUP, A_ID, dist.distributionMessage)
	return { sender, senderStore, receiver, dist }
}

test('HB-660: a failing TOFU pin commit does not lose an already-decrypted plaintext', async () => {
	class FlakyPinStore extends InMemorySignalStore {
		constructor() {
			super()
			this.failuresLeft = 0
		}
		async savePeerIdentity(identifier, key) {
			if (this.failuresLeft > 0) {
				this.failuresLeft -= 1
				throw new Error('host pin write failed (scripted)')
			}
			return super.savePeerIdentity(identifier, key)
		}
	}
	const storeB = new FlakyPinStore()
	const { a, b } = await pairedPeers(storeB)
	// The paired setup already committed B's pin for A once; force the
	// next commit to be the failing one by resetting the counter and
	// dropping the stored pin, so the decrypt below stages a fresh pin.
	storeB.failuresLeft = 2
	await storeB.removePeerIdentity(`${A_ID}.1`)
	const message = await a.encryptForPeer(B_ID, enc.encode('plaintext that must survive'))
	const plaintext = await b.decryptFromPeer(A_ID, message.kind, message.body)
	assert.equal(dec.decode(plaintext), 'plaintext that must survive')
	// Both commit attempts failed (counter exhausted), the pin stays
	// staged; the next successful operation commits it.
	assert.equal(storeB.failuresLeft, 0)
	const reply = await b.encryptForPeer(A_ID, enc.encode('reply'))
	assert.ok(await storeB.loadPeerIdentity(`${A_ID}.1`), 'staged pin is committed by the next successful operation')
	assert.equal(dec.decode(await a.decryptFromPeer(B_ID, reply.kind, reply.body)), 'reply')
})

test('HB-668/HB-708: a signed pre-key id is never re-minted — a repeat call returns the stored record', async () => {
	const store = new InMemorySignalStore()
	const provider = new EngineSignalProvider(store)
	const first = await provider.generateSignedPreKey(5)
	// Publish id 5 in a bundle (it is the highest id, hence current).
	const bundle = await provider.ownPreKeyBundle({ oneTimeCount: 0 })
	assert.equal(bundle.signedPreKey.keyId, 5)
	// The repeat call used to overwrite the private key under the
	// published bundle; now it returns the existing record unchanged.
	const again = await provider.generateSignedPreKey(5)
	assert.deepEqual(again.keyPair.publicKey, first.keyPair.publicKey)
	assert.deepEqual(again.keyPair.privateKey, first.keyPair.privateKey)
	assert.deepEqual(again.signature, first.signature)
	const stored = await store.loadSignedPreKey(5)
	assert.deepEqual(stored.keyPair.publicKey, first.keyPair.publicKey)
	// The bootstrap id behaves the same way.
	const other = new EngineSignalProvider()
	const otherBundle = await other.ownPreKeyBundle({ oneTimeCount: 0 })
	const bootstrap = await other.generateSignedPreKey(otherBundle.signedPreKey.keyId)
	assert.deepEqual(bootstrap.keyPair.publicKey, otherBundle.signedPreKey.keyPair.publicKey)
	// A fresh id still mints fresh material.
	const fresh = await provider.generateSignedPreKey(6)
	assert.equal(fresh.keyId, 6)
	assert.notDeepEqual(fresh.keyPair.publicKey, first.keyPair.publicKey)
})

test('HB-619 add.1: after a restart the public generator refuses ids published by the previous instance', async () => {
	const store = new InMemorySignalStore()
	const first = new EngineSignalProvider(store)
	const bundle = await first.ownPreKeyBundle({ oneTimeCount: 5 })
	const publishedId = bundle.preKeys[0].keyId
	const before = await store.loadPreKey(publishedId)
	const restarted = new EngineSignalProvider(store)
	await assert.rejects(() => restarted.generatePreKeys(publishedId, 2), hasCode('signal/invalid-argument'))
	const after = await store.loadPreKey(publishedId)
	assert.deepEqual(after.keyPair.publicKey, before.keyPair.publicKey, 'published private key material was not overwritten')
})

test('HB-625 add.3: string ids / string high-water mark from the store are rejected before any arithmetic', async () => {
	class StringyStore extends InMemorySignalStore {
		constructor() {
			super()
			this.stringy = false
		}
		async preKeyIds() {
			const ids = await super.preKeyIds()
			return this.stringy ? ids.map((id) => String(id)) : ids
		}
		async loadPreKeyHighWater() {
			const mark = await super.loadPreKeyHighWater()
			return this.stringy && mark !== undefined ? String(mark) : mark
		}
	}
	const store = new StringyStore()
	const provider = new EngineSignalProvider(store)
	const bundle = await provider.ownPreKeyBundle({ oneTimeCount: 3 })
	const publishedId = bundle.preKeys[0].keyId
	const before = await store.loadPreKey(publishedId)
	store.stringy = true
	await assert.rejects(() => provider.generatePreKeys(publishedId, 2), hasCode('signal/corrupt-pre-key'))
	const after = await store.loadPreKey(publishedId)
	assert.deepEqual(after.keyPair.publicKey, before.keyPair.publicKey, 'no silent re-mint happened under string ids')
	const fresh = new EngineSignalProvider(store)
	await assert.rejects(() => fresh.identityKeyPair(), hasCode('signal/corrupt-pre-key'))
})

test('HB-702: high-water store failures surface as SignalError, never raw host errors', async () => {
	class ThrowingSaveStore extends InMemorySignalStore {
		async savePreKeyHighWater() {
			throw new Error('boom-hw-save')
		}
	}
	const saveProvider = new EngineSignalProvider(new ThrowingSaveStore())
	await assert.rejects(() => saveProvider.generatePreKeys(100, 5), hasCode('signal/prekey-failed'))

	class ThrowingLoadStore extends InMemorySignalStore {
		async loadPreKeyHighWater() {
			throw new Error('boom-hw-load')
		}
	}
	const loadProvider = new EngineSignalProvider(new ThrowingLoadStore())
	await assert.rejects(() => loadProvider.generatePreKeys(100, 5), hasCode('signal/prekey-failed'))
	await assert.rejects(() => loadProvider.ownPreKeyBundle({ oneTimeCount: 1 }), hasCode('signal/prekey-failed'))
})

test('HB-675: same-chain distribution re-delivery carries over buffered skipped message keys', async () => {
	const { sender, senderStore, receiver } = await groupPair()
	const bodies = []
	for (let i = 0; i < 7; i += 1) {
		bodies.push(await sender.encryptForGroup(GROUP, enc.encode(`m${i}`)))
	}
	// Receiver takes m6 first: skipped keys for iterations 0..5 buffer.
	assert.equal(dec.decode(await receiver.decryptFromGroup(GROUP, A_ID, bodies[6])), 'm6')
	// Sender re-sends its distribution, re-encoded at its CURRENT
	// iteration (the snapshot-less / migrated shape).
	const ownState = await senderStore.loadSenderKeyState(`own:${GROUP}`)
	await receiver.processGroupDistribution(GROUP, A_ID, encodeDistribution(ownState))
	// The buffered m5 must still decrypt.
	assert.equal(dec.decode(await receiver.decryptFromGroup(GROUP, A_ID, bodies[5])), 'm5')
	assert.equal(dec.decode(await receiver.decryptFromGroup(GROUP, A_ID, bodies[0])), 'm0')
})

test('HB-675 add.1: fast-forward re-delivery derives skipped keys for the jumped-over iterations', async () => {
	const { sender, senderStore, receiver } = await groupPair()
	const bodies = []
	for (let i = 0; i < 7; i += 1) {
		bodies.push(await sender.encryptForGroup(GROUP, enc.encode(`m${i}`)))
	}
	assert.equal(dec.decode(await receiver.decryptFromGroup(GROUP, A_ID, bodies[0])), 'm0')
	assert.equal(dec.decode(await receiver.decryptFromGroup(GROUP, A_ID, bodies[1])), 'm1')
	// Re-delivery encoded from the sender's advanced state (iteration 7).
	const ownState = await senderStore.loadSenderKeyState(`own:${GROUP}`)
	await receiver.processGroupDistribution(GROUP, A_ID, encodeDistribution(ownState))
	// A late arrival from the jumped-over backlog still decrypts.
	assert.equal(dec.decode(await receiver.decryptFromGroup(GROUP, A_ID, bodies[4])), 'm4')
	assert.equal(dec.decode(await receiver.decryptFromGroup(GROUP, A_ID, bodies[2])), 'm2')
})

test('HB-517 add.1 facet B / HB-647: same key id and signer with a forked chain key is rejected', async () => {
	const { sender, receiver, dist } = await groupPair()
	const parsed = JSON.parse(dec.decode(dist.distributionMessage))
	parsed.chainKey = Buffer.from(new Uint8Array(32).fill(7)).toString('base64')
	await assert.rejects(
		() => receiver.processGroupDistribution(GROUP, A_ID, enc.encode(JSON.stringify(parsed))),
		hasCode('signal/distribution-mismatch')
	)
	// The genuine chain is untouched.
	const body = await sender.encryptForGroup(GROUP, enc.encode('genuine'))
	assert.equal(dec.decode(await receiver.decryptFromGroup(GROUP, A_ID, body)), 'genuine')
})

test('HB-517 add.2: inflated iteration carrying a stale chain key is rejected; the live chain keeps working', async () => {
	const { sender, receiver, dist } = await groupPair()
	const bodies = []
	for (let i = 0; i < 6; i += 1) {
		bodies.push(await sender.encryptForGroup(GROUP, enc.encode(`m${i}`)))
	}
	assert.equal(dec.decode(await receiver.decryptFromGroup(GROUP, A_ID, bodies[0])), 'm0')
	assert.equal(dec.decode(await receiver.decryptFromGroup(GROUP, A_ID, bodies[1])), 'm1')
	const parsed = JSON.parse(dec.decode(dist.distributionMessage))
	parsed.iteration = 5 // chainKey stays the iteration-0 key from the original distribution
	await assert.rejects(
		() => receiver.processGroupDistribution(GROUP, A_ID, enc.encode(JSON.stringify(parsed))),
		hasCode('signal/distribution-mismatch')
	)
	for (let i = 2; i < 6; i += 1) {
		assert.equal(dec.decode(await receiver.decryptFromGroup(GROUP, A_ID, bodies[i])), `m${i}`)
	}
})

test('HB-695: a distribution carrying a retired (rotated-away) key id is rejected as stale', async () => {
	const receiver = new EngineSignalProvider()
	const first = new EngineSignalProvider()
	const dist1 = await first.createGroupSession(GROUP)
	await receiver.processGroupDistribution(GROUP, A_ID, dist1.distributionMessage)
	const oldBody = await first.encryptForGroup(GROUP, enc.encode('under k1'))
	assert.equal(dec.decode(await receiver.decryptFromGroup(GROUP, A_ID, oldBody)), 'under k1')

	// The sender rotates: a fresh chain under a new key id.
	const second = new EngineSignalProvider()
	const dist2 = await second.createGroupSession(GROUP)
	assert.notEqual(dist2.keyId, dist1.keyId)
	await receiver.processGroupDistribution(GROUP, A_ID, dist2.distributionMessage)
	const newBody = await second.encryptForGroup(GROUP, enc.encode('under k2'))
	assert.equal(dec.decode(await receiver.decryptFromGroup(GROUP, A_ID, newBody)), 'under k2')

	// The delayed copy of the retired distribution must not roll the chain back.
	await assert.rejects(
		() => receiver.processGroupDistribution(GROUP, A_ID, dist1.distributionMessage),
		hasCode('signal/distribution-stale')
	)
	const afterBody = await second.encryptForGroup(GROUP, enc.encode('still k2'))
	assert.equal(dec.decode(await receiver.decryptFromGroup(GROUP, A_ID, afterBody)), 'still k2')
})

test('HB-693: one never-settling store call in a hinted op does not wedge other peers', async () => {
	// Dedicated peer ids: the engine serialises jobs per address in a
	// process-wide queue, and this test deliberately leaves one job
	// unsettled — it must not poison the shared ids other tests use.
	const HA = '628911'
	const HB = '628922'
	const HC = '628933'
	class HangingStore extends InMemorySignalStore {
		constructor() {
			super()
			this.hangAlice = false
		}
		async loadSession(address) {
			if (this.hangAlice && address === `${HA}.1`) {
				return new Promise(() => {})
			}
			return super.loadSession(address)
		}
	}
	const storeB = new HangingStore()
	const a = new EngineSignalProvider()
	// Pre-seed B's identity through a donor on the same store:
	// a cold identity bootstrap (seed-heal mint) takes longer
	// than this test's 2s operation budget, and the bootstrap
	// is not the hinted peer operation under test.
	const donor = new EngineSignalProvider(storeB)
	await donor.ownPreKeyBundle({ oneTimeCount: 5 })
	const b = new EngineSignalProvider(storeB, { operationTimeoutMs: 2_000 })
	await a.processPeerBundle(HB, await bundleFor(b))
	await b.processPeerBundle(HA, await bundleFor(a, 600))
	const message = await a.encryptForPeer(HB, enc.encode('wedged message'))
	// Pre-generate every bundle before the wedge: bundle
	// generation runs identity bootstrap / pre-key heal work
	// on the identity chain, which is not the hinted peer
	// operation under test.
	const carol = new EngineSignalProvider()
	const carolBundle = await bundleFor(carol, 700)
	const bBundleForCarol = await bundleFor(b, 900)

	storeB.hangAlice = true
	await assert.rejects(() => b.decryptFromPeer(HA, message.kind, message.body), hasCode('signal/lock-timeout'))

	// A different peer's hinted operation must still reach the engine
	// and complete, even though the wedged operation never settles.
	await b.processPeerBundle(HC, carolBundle)
	await carol.processPeerBundle(HB, bBundleForCarol)
	const carolMessage = await carol.encryptForPeer(HB, enc.encode('carol still works'))
	storeB.hangAlice = false
	assert.equal(dec.decode(await b.decryptFromPeer(HC, carolMessage.kind, carolMessage.body)), 'carol still works')
})

test('HB-712: a stale message from an archived session does not corrupt the open session', async () => {
	const a = new EngineSignalProvider()
	const b = new EngineSignalProvider()
	await a.processPeerBundle(B_ID, await bundleFor(b))
	await b.processPeerBundle(A_ID, await bundleFor(a, 600))

	const m0 = await a.encryptForPeer(B_ID, enc.encode('m0'))
	assert.equal(dec.decode(await b.decryptFromPeer(A_ID, m0.kind, m0.body)), 'm0')
	const r0 = await b.encryptForPeer(A_ID, enc.encode('r0'))
	assert.equal(dec.decode(await a.decryptFromPeer(B_ID, r0.kind, r0.body)), 'r0')
	// A message under the FIRST session, held back until after re-key.
	const m1Stale = await a.encryptForPeer(B_ID, enc.encode('stale-s1'))
	assert.equal(m1Stale.kind, 'msg')

	// Re-key: A builds a fresh session from a fresh bundle; when the
	// new session's first pkmsg arrives, B archives the first session
	// and opens the new one — both now live in B's record for A.
	await a.processPeerBundle(B_ID, await bundleFor(b, 800))
	const pk2 = await a.encryptForPeer(B_ID, enc.encode('pk2'))
	assert.equal(pk2.kind, 'pkmsg')
	assert.equal(dec.decode(await b.decryptFromPeer(A_ID, pk2.kind, pk2.body)), 'pk2')
	const r1 = await b.encryptForPeer(A_ID, enc.encode('r1'))
	assert.equal(dec.decode(await a.decryptFromPeer(B_ID, r1.kind, r1.body)), 'r1')
	const m2 = await a.encryptForPeer(B_ID, enc.encode('m2'))
	assert.equal(dec.decode(await b.decryptFromPeer(A_ID, m2.kind, m2.body)), 'm2')
	const m3 = await a.encryptForPeer(B_ID, enc.encode('m3'))

	// The stale message still decrypts under its archived session…
	assert.equal(dec.decode(await b.decryptFromPeer(A_ID, m1Stale.kind, m1Stale.body)), 'stale-s1')
	// …and the open session is undamaged: fresh traffic keeps flowing.
	assert.equal(dec.decode(await b.decryptFromPeer(A_ID, m3.kind, m3.body)), 'm3')
	const m4 = await a.encryptForPeer(B_ID, enc.encode('m4'))
	assert.equal(dec.decode(await b.decryptFromPeer(A_ID, m4.kind, m4.body)), 'm4')
})
