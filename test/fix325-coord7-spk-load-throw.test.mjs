// fix325-coord7-spk-load-throw.test.mjs — batch 3.0.25
// group COORD7 regression (item 339):
// - HB-976 addendum 3: a stored signed pre-key whose LOAD
//   throws (a host store materialising corrupt persisted
//   bytes) wedged the identity bootstrap permanently —
//   identityKeyPair, ownPreKeyBundle and generateSignedPreKey
//   all rejected on every attempt and the heal mint never
//   ran, although a loadable-but-not-whole record healed.
//   The occupant variant wedged the heal mint itself: a
//   load throw on the probed slot answered prekey-failed
//   with the ids unchanged. A healable load throw (a raw
//   host throw, or the structured corrupt-signed-pre-key
//   refusal) now reads as not-whole at the heal sites: the
//   bootstrap mints a replacement at the next
//   verified-empty id, and the probe steps over the
//   unreadable slot. A structured store failure still
//   propagates — an outage is not corruption.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { SignalError } from '../dist/esm/kernel/errors.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const codeOf = async (fn) => {
	try {
		await fn()
		return 'NO-THROW'
	} catch (err) {
		return err instanceof SignalError ? err.code : `RAW:${String(err)}`
	}
}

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
	signedPreKeyIds: () => base.signedPreKeyIds(),
	loadPreKeyHighWater: () => base.loadPreKeyHighWater(),
	savePreKeyHighWater: (m) => base.savePreKeyHighWater(m),
	loadSession: (a) => base.loadSession(a),
	saveSession: (a, s) => base.saveSession(a, s),
	removeSession: (a) => base.removeSession(a),
	sessionAddresses: () => base.sessionAddresses(),
	loadPeerIdentity: (i) => base.loadPeerIdentity(i),
	savePeerIdentity: (i, k) => base.savePeerIdentity(i, k),
	removePeerIdentity: (i) => base.removePeerIdentity(i),
	peerIdentityIds: () => base.peerIdentityIds(),
	loadRetiredSenderKeyIds: (k) => base.loadRetiredSenderKeyIds(k),
	saveRetiredSenderKeyIds: (k, ids) => base.saveRetiredSenderKeyIds(k, ids),
	loadSenderKeyState: (k) => base.loadSenderKeyState(k),
	saveSenderKeyState: (k, s) => base.saveSenderKeyState(k, s),
	loadGroupSenderKeyHolders: (g) => base.loadGroupSenderKeyHolders(g),
	saveGroupSenderKeyHolders: (g, h) => base.saveGroupSenderKeyHolders(g, h),
	loadSessionPruneTombstones: (a) => base.loadSessionPruneTombstones(a),
	saveSessionPruneTombstones: (a, t) => base.saveSessionPruneTombstones(a, t),
	...overrides
})

// A store already holding an identity and signed pre-key
// id 1, bootstrapped by a throwaway provider.
const seededBase = async () => {
	const base = new InMemorySignalStore()
	const seed = new EngineSignalProvider(base)
	await seed.identityKeyPair()
	assert.deepEqual(await base.signedPreKeyIds(), [1], 'the seed store holds signed pre-key id 1')
	return base
}

test('HB-976 addendum 3 (fix325-coord7-spk-load-throw) (control): a healthy stored signed pre-key bootstraps without a heal mint', async () => {
	const base = await seededBase()
	const provider = new EngineSignalProvider(wrapStore(base))
	const identity = await provider.identityKeyPair()
	assert.ok(identity.publicKey.length > 0)
	const bundle = await provider.ownPreKeyBundle({ oneTimeCount: 1 })
	assert.equal(bundle.signedPreKey.keyId, 1, 'the stored record publishes as-is')
	assert.deepEqual(await base.signedPreKeyIds(), [1], 'no heal mint landed')
})

test('HB-976 addendum 3 (fix325-coord7-spk-load-throw): a raw load throw on the current signed pre-key heals by mint instead of wedging the bootstrap', async () => {
	const base = await seededBase()
	let healed = false
	const store = wrapStore(base, {
		loadSignedPreKey: async (id) => {
			if (!healed && (id === undefined || id === 1)) {
				throw new Error('stored signed pre-key bytes do not parse')
			}
			return base.loadSignedPreKey(id)
		},
		saveSignedPreKey: async (record) => {
			await base.saveSignedPreKey(record)
			if (record.keyId === 2) healed = true
		}
	})
	const provider = new EngineSignalProvider(store)
	const identity = await provider.identityKeyPair()
	assert.ok(identity.publicKey.length > 0, 'pre-fix the bootstrap rejected identity-failed on every attempt')
	assert.deepEqual(await base.signedPreKeyIds(), [1, 2], 'the heal mint saved a replacement')
	const bundle = await provider.ownPreKeyBundle({ oneTimeCount: 1 })
	assert.equal(bundle.signedPreKey.keyId, 2, 'the bundle publishes the healed record')
	const generated = await provider.generateSignedPreKey(2)
	assert.equal(generated.keyId, 2, 'the generator serves the healed record')
})

test('HB-976 addendum 3 (fix325-coord7-spk-load-throw): a corrupt-signed-pre-key load refusal heals the same way', async () => {
	const base = await seededBase()
	let healed = false
	const store = wrapStore(base, {
		loadSignedPreKey: async (id) => {
			if (!healed && id === undefined) {
				throw new SignalError('corrupt-signed-pre-key', 'a stored signed pre-key record is inconsistent')
			}
			return base.loadSignedPreKey(id)
		},
		saveSignedPreKey: async (record) => {
			await base.saveSignedPreKey(record)
			if (record.keyId === 2) healed = true
		}
	})
	const provider = new EngineSignalProvider(store)
	await provider.identityKeyPair()
	assert.deepEqual(await base.signedPreKeyIds(), [1, 2], 'pre-fix the refusal propagated and no mint landed')
	const bundle = await provider.ownPreKeyBundle({ oneTimeCount: 1 })
	assert.equal(bundle.signedPreKey.keyId, 2)
})

test('HB-976 addendum 3 (fix325-coord7-spk-load-throw): a load throw on the probed occupant slot steps over instead of wedging the heal mint', async () => {
	const base = await seededBase()
	const store = wrapStore(base, {
		loadSignedPreKey: async (id) => {
			if (id === 2) {
				throw new Error('slot 2 bytes do not parse')
			}
			const record = await base.loadSignedPreKey(id)
			if (id === undefined && record !== undefined && record.keyId === 1) {
				// A loadable but not-whole current record: the
				// heal mint starts probing at id 2.
				const signature = new Uint8Array(record.signature)
				signature[0] ^= 0xff
				return { ...record, signature }
			}
			return record
		}
	})
	const provider = new EngineSignalProvider(store)
	await provider.identityKeyPair()
	assert.deepEqual(await base.signedPreKeyIds(), [1, 3], 'pre-fix the mint wedged on prekey-failed with ids [1]')
	const bundle = await provider.ownPreKeyBundle({ oneTimeCount: 1 })
	assert.equal(bundle.signedPreKey.keyId, 3, 'the bundle publishes the stepped-over mint')
})

test('HB-976 addendum 3 (fix325-coord7-spk-load-throw) (control): a structured store failure still propagates and mints nothing', async () => {
	const base = await seededBase()
	const store = wrapStore(base, {
		loadSignedPreKey: async () => {
			throw new SignalError('store-failed', 'the store is unavailable')
		}
	})
	const provider = new EngineSignalProvider(store)
	assert.equal(
		await codeOf(() => provider.identityKeyPair()),
		'signal/store-failed',
		'an outage is not corruption and must not be healed over'
	)
	assert.deepEqual(await base.signedPreKeyIds(), [1], 'no mint landed over the outage')
})
