// fix324-store-spk-fingerprint-format.test.mjs — Batch
// 3.0.24 regression tests (group F, store/auth/migration):
// - HB-1015 add. 27: the adapter's signed-pre-key load
//   treated any string identityFingerprint stamp differing
//   from the stored identity's as "superseded" and skipped
//   signature verification. A malformed stamp ("x") on a
//   garbage-signed record loaded clean. The save side only
//   ever writes a sha256 hex digest (64 lowercase hex), so
//   only a well-formed foreign digest takes the superseded
//   path now; any other present stamp is corrupt.
// Fully offline.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'
import { MemoryAuthKeyValueStore, makeAuthStateFromStore } from '../dist/esm/store/index.js'

const rejectsWithCode = async (promise, code) => {
	await assert.rejects(promise, (err) => {
		assert.ok(!(err instanceof TypeError), `expected a structured error, got raw TypeError: ${err.message}`)
		assert.equal(err.code, code)
		return true
	})
}

const b64 = (bytes) => Buffer.from(bytes).toString('base64')

const seedStore = async (stamp) => {
	const donor = new EngineSignalProvider(new InMemorySignalStore())
	const identity = await donor.identityKeyPair()
	const bundle = await donor.ownPreKeyBundle({ oneTimeCount: 0 })
	const backend = new MemoryAuthKeyValueStore()
	await backend.set('default:identity', JSON.stringify({ public: b64(identity.publicKey), private: b64(identity.privateKey) }))
	const record = {
		keyId: bundle.signedPreKey.keyId,
		public: b64(bundle.signedPreKey.keyPair.publicKey),
		private: b64(bundle.signedPreKey.keyPair.privateKey),
		// Garbage signature: never verifies against the identity.
		signature: b64(new Uint8Array(64).fill(0x5a))
	}
	if (stamp !== undefined) {
		record.identityFingerprint = stamp
	}

	await backend.set(`default:signed-pre-key:${record.keyId}`, JSON.stringify(record))
	return { auth: makeAuthStateFromStore(backend), identity, keyId: record.keyId }
}

test('HB-1015 add.27: a malformed "x" stamp no longer skips signature verification', async () => {
	const { auth, keyId } = await seedStore('x')
	await rejectsWithCode(auth.signalStore.loadSignedPreKey(keyId), 'auth-state/corrupt-record')
})

test('HB-1015 add.27: non-string and short-hex stamps are corrupt too', async () => {
	for (const stamp of [42, 'abcd', 'A'.repeat(64), 'g'.repeat(64)]) {
		const { auth, keyId } = await seedStore(stamp)
		await rejectsWithCode(auth.signalStore.loadSignedPreKey(keyId), 'auth-state/corrupt-record')
	}
})

test('HB-1015 add.27: control — a well-formed foreign digest still takes the superseded path', async () => {
	const foreign = createHash('sha256').update(new Uint8Array(33).fill(9)).digest('hex')
	const { auth, keyId } = await seedStore(foreign)
	const loaded = await auth.signalStore.loadSignedPreKey(keyId)
	assert.equal(loaded.keyId, keyId, 'the superseded record loads for the provider to judge')
})

test('HB-1015 add.27: control — the matching digest with a garbage signature still refuses', async () => {
	const donor = new EngineSignalProvider(new InMemorySignalStore())
	const identity = await donor.identityKeyPair()
	const matching = createHash('sha256').update(identity.publicKey).digest('hex')
	const bundle = await donor.ownPreKeyBundle({ oneTimeCount: 0 })
	const backend = new MemoryAuthKeyValueStore()
	await backend.set('default:identity', JSON.stringify({ public: b64(identity.publicKey), private: b64(identity.privateKey) }))
	await backend.set(
		`default:signed-pre-key:${bundle.signedPreKey.keyId}`,
		JSON.stringify({
			keyId: bundle.signedPreKey.keyId,
			public: b64(bundle.signedPreKey.keyPair.publicKey),
			private: b64(bundle.signedPreKey.keyPair.privateKey),
			signature: b64(new Uint8Array(64).fill(0x5a)),
			identityFingerprint: matching
		})
	)
	const auth = makeAuthStateFromStore(backend)
	await rejectsWithCode(auth.signalStore.loadSignedPreKey(bundle.signedPreKey.keyId), 'auth-state/corrupt-record')
})

test('HB-1015 add.27: control — no stamp with a garbage signature still refuses', async () => {
	const { auth, keyId } = await seedStore(undefined)
	await rejectsWithCode(auth.signalStore.loadSignedPreKey(keyId), 'auth-state/corrupt-record')
})
