// fix324-signal-seed-sweep.test.mjs — Batch 3.0.24
// regression tests (group E, signal):
// - HB-967 add. 5: the seed fill-empty sweep took the
//   newest signed pre-key as its only witness for foreign
//   state. A partial restore that lost identity+SPK but
//   kept old-era sessions passed the sweep untouched, and
//   the corpse sessions wedged every later decrypt. An
//   absent SPK beside identity-bound state is now itself
//   the foreign verdict; an empty store stays a no-op.
// - HB-967 add. 6: the sweep re-minted only the newest
//   signed pre-key when the store offered no id
//   enumeration, leaving older foreign ids wedged behind
//   the never-re-mint rule. The sweep now probes the id
//   range under a written budget with periodic yields.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { SignalError } from '../dist/esm/kernel/errors.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const enc = new TextEncoder()
const dec = new TextDecoder()

const codeOf = async (fn) => {
	try {
		await fn()
		return 'NO-THROW'
	} catch (err) {
		return err instanceof SignalError ? err.code : `RAW:${String(err)}`
	}
}

const bundleOf = async (provider) => {
	const bundle = await provider.ownPreKeyBundle({ oneTimeCount: 1 })
	return {
		registrationId: await provider.registrationId(),
		identityKey: (await provider.identityKeyPair()).publicKey,
		signedPreKey: {
			keyId: bundle.signedPreKey.keyId,
			publicKey: bundle.signedPreKey.keyPair.publicKey,
			signature: bundle.signedPreKey.signature
		},
		oneTimePreKey: { keyId: bundle.preKeys[0].keyId, publicKey: bundle.preKeys[0].keyPair.publicKey }
	}
}

const wrapStore = (inner, overrides = {}) => ({
	loadIdentity: () => inner.loadIdentity(),
	saveIdentity: (v) => inner.saveIdentity(v),
	loadRegistrationId: () => inner.loadRegistrationId(),
	saveRegistrationId: (v) => inner.saveRegistrationId(v),
	loadPreKey: (id) => inner.loadPreKey(id),
	savePreKey: (r) => inner.savePreKey(r),
	removePreKey: (id) => inner.removePreKey(id),
	preKeyIds: () => inner.preKeyIds(),
	loadSignedPreKey: (id) => inner.loadSignedPreKey(id),
	saveSignedPreKey: (r) => inner.saveSignedPreKey(r),
	signedPreKeyIds: () => inner.signedPreKeyIds(),
	loadSession: (a) => inner.loadSession(a),
	saveSession: (a, s) => inner.saveSession(a, s),
	sessionAddresses: () => inner.sessionAddresses(),
	peerIdentityIds: () => inner.peerIdentityIds(),
	loadPeerIdentity: (id) => inner.loadPeerIdentity(id),
	savePeerIdentity: (id, k) => inner.savePeerIdentity(id, k),
	removeSession: (a) => inner.removeSession(a),
	removePeerIdentity: (id) => inner.removePeerIdentity(id),
	loadPreKeyHighWater: () => inner.loadPreKeyHighWater(),
	savePreKeyHighWater: (m) => inner.savePreKeyHighWater(m),
	loadSenderKeyState: (k) => inner.loadSenderKeyState(k),
	saveSenderKeyState: (k, s) => inner.saveSenderKeyState(k, s),
	senderKeyStateKeys: () => inner.senderKeyStateKeys(),
	loadRetiredSenderKeyIds: (k) => inner.loadRetiredSenderKeyIds(k),
	saveRetiredSenderKeyIds: (k, ids) => inner.saveRetiredSenderKeyIds(k, ids),
	loadGroupSenderKeyHolders: (g) => inner.loadGroupSenderKeyHolders(g),
	saveGroupSenderKeyHolders: (g, h) => inner.saveGroupSenderKeyHolders(g, h),
	loadSessionPruneTombstones: (a) => inner.loadSessionPruneTombstones(a),
	saveSessionPruneTombstones: (a, t) => inner.saveSessionPruneTombstones(a, t),
	...overrides
})

// A store that has lost its identity and signed-pre-key
// slots (partial restore) while sessions and pins survive.
// Saves land normally and end the loss.
const partialRestoreStore = (inner) => {
	const lost = { identity: false, signedPreKey: false, identitySaved: false, signedPreKeySaved: false }
	const store = wrapStore(inner, {
		loadIdentity: async () => (lost.identity && !lost.identitySaved ? undefined : inner.loadIdentity()),
		saveIdentity: async (v) => {
			lost.identitySaved = true
			return inner.saveIdentity(v)
		},
		loadSignedPreKey: async (id) =>
			lost.signedPreKey && !lost.signedPreKeySaved ? undefined : inner.loadSignedPreKey(id),
		saveSignedPreKey: async (r) => {
			lost.signedPreKeySaved = true
			return inner.saveSignedPreKey(r)
		},
		signedPreKeyIds: async () => (lost.signedPreKey && !lost.signedPreKeySaved ? [] : inner.signedPreKeyIds())
	})
	return { lost, store }
}

test('HB-967 add. 5: seed fill-empty sweeps old-era sessions when the SPK witness is absent', async () => {
	const inner = new InMemorySignalStore()
	const { lost, store } = partialRestoreStore(inner)
	const era = new EngineSignalProvider(store)
	const b = new EngineSignalProvider(new InMemorySignalStore())

	// Old era: identity A with a live session to B.
	await era.processPeerBundle('628222', await bundleOf(b))
	const seedMessage = await era.encryptForPeer('628222', enc.encode('era-seed'))
	assert.equal(dec.decode(await b.decryptFromPeer('628111', seedMessage.kind, seedMessage.body)), 'era-seed')
	const eraReply = await b.encryptForPeer('628111', enc.encode('era-reply'))
	assert.deepEqual(await inner.sessionAddresses(), ['628222.1'])

	// Partial restore: identity + SPK slots lost, the
	// old-era session and pin survive.
	lost.identity = true
	lost.signedPreKey = true

	const c = new EngineSignalProvider(new InMemorySignalStore())
	const seedIdentity = await c.identityKeyPair()
	const restored = new EngineSignalProvider(store)
	await restored.seedIdentity({
		identity: { publicKey: seedIdentity.publicKey, privateKey: seedIdentity.privateKey },
		registrationId: await c.registrationId()
	})

	// Pre-fix the corpse session survived the seed.
	assert.deepEqual(await inner.sessionAddresses(), [], 'the old-era session is swept')
	assert.deepEqual(await inner.peerIdentityIds(), [], 'the old-era pin is swept')

	// The restored provider bootstraps under the seed
	// identity and the era message fails as a missing
	// session, not against the corpse.
	const bundle = await restored.ownPreKeyBundle({ oneTimeCount: 1 })
	assert.ok(bundle.signedPreKey)
	assert.equal(await codeOf(() => restored.decryptFromPeer('628222', eraReply.kind, eraReply.body)), 'signal/no-session')
})

test('HB-967 add. 5 control: seeding an empty store stays a clean bootstrap', async () => {
	const store = new InMemorySignalStore()
	const c = new EngineSignalProvider(new InMemorySignalStore())
	const seedIdentity = await c.identityKeyPair()
	const restored = new EngineSignalProvider(store)
	await restored.seedIdentity({
		identity: { publicKey: seedIdentity.publicKey, privateKey: seedIdentity.privateKey },
		registrationId: await c.registrationId()
	})
	const bundle = await restored.ownPreKeyBundle({ oneTimeCount: 1 })
	assert.ok(bundle.signedPreKey)
	assert.deepEqual(await store.sessionAddresses(), [])
})

test('HB-967 add. 6: the sweep probes older foreign signed pre-key ids without an enumeration', async () => {
	const inner = new InMemorySignalStore()
	const { lost, store: baseStore } = partialRestoreStore(inner)
	// Same partial restore, but the store offers no signed
	// pre-key id enumeration at all.
	const store = { ...baseStore, signedPreKeyIds: undefined }
	const era = new EngineSignalProvider(store)

	// Old era mints signed pre-key ids 1, 2 and 3.
	await era.identityKeyPair()
	await era.ownPreKeyBundle({ oneTimeCount: 1, rotateSignedPreKey: true })
	await era.ownPreKeyBundle({ oneTimeCount: 1, rotateSignedPreKey: true })
	assert.ok(await inner.loadSignedPreKey(1))
	assert.ok(await inner.loadSignedPreKey(3))

	lost.identity = true
	const c = new EngineSignalProvider(new InMemorySignalStore())
	const seedIdentity = await c.identityKeyPair()
	const restored = new EngineSignalProvider(store)
	await restored.seedIdentity({
		identity: { publicKey: seedIdentity.publicKey, privateKey: seedIdentity.privateKey },
		registrationId: await c.registrationId()
	})

	// Pre-fix only id 3 was re-minted; ids 1 and 2 stayed
	// wedged behind the never-re-mint rule.
	const first = await restored.generateSignedPreKey(1)
	assert.ok(first)
	assert.deepEqual([...first.keyPair.publicKey], [...(await inner.loadSignedPreKey(1)).keyPair.publicKey])
	const second = await restored.generateSignedPreKey(2)
	assert.ok(second)
	// The re-minted records verify under the seed identity:
	// a peer bundle built from id 1 processes cleanly.
	const peer = new EngineSignalProvider(new InMemorySignalStore())
	await peer.processPeerBundle('628111', {
		registrationId: await restored.registrationId(),
		identityKey: (await restored.identityKeyPair()).publicKey,
		signedPreKey: { keyId: first.keyId, publicKey: first.keyPair.publicKey, signature: first.signature }
	})
})
