// fix324-store-echo-cap.test.mjs — Batch 3.0.24 regression
// tests (group F, store/auth/migration):
// - HB-982 add. 112: rejected values were echoed uncapped
//   into store-boundary error messages — a 100.000-character
//   rejected id produced a 100KB error message (and log
//   line). Echoes are now capped at 512 characters, the
//   same bound safeErrorMessage applies to foreign text.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { normalizeCredentials } from '../dist/esm/kernel/session/creds.js'
import { generateX25519KeyPair } from '../dist/esm/kernel/session/crypto.js'
import { BoundedMap, MemoryAuthKeyValueStore, makeAuthStateFromStore } from '../dist/esm/store/index.js'

const HUGE = 'x'.repeat(100_000)

const messageOf = (err) => {
	assert.ok(err && typeof err.message === 'string')
	assert.ok(err.message.length <= 700, `error message must stay bounded, got ${err.message.length} chars`)
	return err.message
}

test('HB-982 add.112: a huge rejected pre-key id echoes capped', async () => {
	const { EngineSignalProvider, InMemorySignalStore } = await import('../dist/esm/signal/index.js')
	const bundle = await new EngineSignalProvider(new InMemorySignalStore()).ownPreKeyBundle({ oneTimeCount: 1 })
	const auth = makeAuthStateFromStore(new MemoryAuthKeyValueStore())
	await assert.rejects(auth.signalStore.savePreKey({ keyId: HUGE, keyPair: bundle.preKeys[0].keyPair }), (err) => {
		assert.equal(err.code, 'auth-state/invalid-id')
		messageOf(err)
		return true
	})
})

test('HB-982 add.112: a huge rejected BoundedMap cap echoes capped in message and context', () => {
	assert.throws(
		() => new BoundedMap({ maxEntries: HUGE }),
		(err) => {
			assert.equal(err.code, 'config/invalid-max-entries')
			messageOf(err)
			assert.ok(String(err.context?.maxEntries).length <= 512)
			return true
		}
	)
	assert.throws(
		() => new BoundedMap({ maxEntries: 10, ttlMs: HUGE }),
		(err) => {
			assert.equal(err.code, 'config/invalid-ttl')
			messageOf(err)
			assert.ok(String(err.context?.ttlMs).length <= 512)
			return true
		}
	)
})

test('HB-982 add.112: a numeric BoundedMap rejection keeps its number in context', () => {
	assert.throws(
		() => new BoundedMap({ maxEntries: -5 }),
		(err) => {
			assert.equal(err.context?.maxEntries, -5)
			return true
		}
	)
})

test('HB-982 add.112: a huge rejected registrationId echoes capped (creds surface)', () => {
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	assert.throws(
		() =>
			normalizeCredentials({
				identityKey: { public: identity.publicKey, private: identity.privateKey },
				noiseKey: { public: noise.publicKey, private: noise.privateKey },
				registrationId: HUGE,
				me: { id: '6212345@s.whatsapp.net' }
			}),
		(err) => {
			assert.equal(err.code, 'session/bad-credentials')
			messageOf(err)
			return true
		}
	)
})
