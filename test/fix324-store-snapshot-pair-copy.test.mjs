// fix324-store-snapshot-pair-copy.test.mjs — Batch 3.0.24
// regression tests (group F, store/auth/migration):
// - HB-1004 add. 273: snapshotCredentials judged pair
//   consistency on copies but copied from the host views
//   later, after other field getters ran — a `me` getter
//   mutating identityKey.publicKey bytes between the assert
//   and the copy produced a snapshot whose pair no assert
//   had judged (re-snapshotting it refused). requirePairShape
//   now returns the copies the assert judged.
// - HB-1004 add. 274: creds copyBytes built its copy through
//   Symbol.species — a subclass whose species fabricates
//   another buffer silently substituted foreign bytes (a
//   100-byte blob snapshot as 3 bytes of 9s). The copy is
//   now allocated and filled per index.
// - HB-1004 add. 247/248 (creds slice): revoked creds fields
//   take the structured session/bad-credentials verdict at
//   every creds boundary (the guarded probes pinned).
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { MemoryCredsStore, normalizeCredentials, snapshotCredentials } from '../dist/esm/kernel/session/creds.js'
import { generateX25519KeyPair } from '../dist/esm/kernel/session/crypto.js'

const hasCode = (code) => (err) => err && err.code === code

const revoked = (target) => {
	const { proxy, revoke } = Proxy.revocable(target, {})
	revoke()
	return proxy
}

const validCreds = () => {
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	return normalizeCredentials({
		identityKey: { public: identity.publicKey, private: identity.privateKey },
		noiseKey: { public: noise.publicKey, private: noise.privateKey },
		registrationId: 4242,
		me: { id: '6212345@s.whatsapp.net' }
	})
}

test('HB-1004 add.273: a me getter mutating the identity public key cannot split the snapshot pair', () => {
	const creds = validCreds()
	const originalPublic = Buffer.from(creds.identityKey.publicKey)
	let mutated = false
	const hostile = { ...creds }
	Object.defineProperty(hostile, 'me', {
		enumerable: true,
		get() {
			if (!mutated) {
				mutated = true
				// Corrupt the host view after requirePairShape
				// has judged the pair, before the snapshot copy.
				creds.identityKey.publicKey[0] ^= 0xff
			}

			return creds.me
		}
	})
	const snapshot = snapshotCredentials(hostile)
	assert.ok(snapshot.identityKey.publicKey.equals(originalPublic), 'the snapshot must carry the pair the assert judged')
	// The snapshot is internally consistent: it re-snapshots
	// cleanly (pre-fix it refused as a mismatched pair).
	const again = snapshotCredentials(snapshot)
	assert.ok(again.identityKey.publicKey.equals(originalPublic))
})

class FabricatingSpeciesKey extends Uint8Array {
	static get [Symbol.species]() {
		return class extends Uint8Array {
			constructor() {
				super(3)
				this.fill(9)
			}
		}
	}
}

test('HB-1004 add.274: a species-fabricating blob snapshots byte-for-byte', () => {
	const creds = validCreds()
	const blob = new FabricatingSpeciesKey(100)
	blob.fill(7)
	const snapshot = snapshotCredentials({ ...creds, accountDetails: blob })
	assert.equal(snapshot.accountDetails.length, 100)
	assert.ok(snapshot.accountDetails.every((byte) => byte === 7))
})

test('HB-1004 add.274: a species-fabricating pairingCodeRef snapshots byte-for-byte', () => {
	const creds = validCreds()
	const blob = new FabricatingSpeciesKey(48)
	blob.fill(3)
	// Batch 3.0.32 integration (HB-974 addendum 85): the
	// ref rides a complete answered provisional set — a
	// ref beside the registered `me` with no code/stamp
	// refuses at coherence before the species copy is
	// judged. The byte-for-byte verdict is unchanged.
	const eph = generateX25519KeyPair()
	const snapshot = snapshotCredentials({
		...creds,
		pairingCode: 'ABCD1234',
		pairingEphemeralKeyPair: eph,
		pairingCodeRef: blob,
		pairingCodeGeneratedAt: Date.now()
	})
	assert.equal(snapshot.pairingCodeRef.length, 48)
	assert.ok(snapshot.pairingCodeRef.every((byte) => byte === 3))
})

test('HB-1004 add.247/248 creds slice: revoked creds fields refuse structured at every boundary', async () => {
	const creds = validCreds()
	assert.throws(() => snapshotCredentials({ ...creds, identityKey: revoked({}) }), hasCode('session/bad-credentials'))
	assert.throws(() => snapshotCredentials({ ...creds, me: revoked({}) }), hasCode('session/bad-credentials'))
	assert.throws(
		() => normalizeCredentials({ identityKey: revoked({}), noiseKey: creds.noiseKey, registrationId: 1, me: creds.me }),
		hasCode('session/bad-credentials')
	)
	const store = new MemoryCredsStore()
	await assert.rejects(store.save({ ...creds, noiseKey: revoked({}) }), hasCode('session/bad-credentials'))
	await store.save(creds)
	assert.ok(await store.load())
})
