// fix324-store-catch-instanceof-guards.test.mjs — Batch 3.0.24
// regression tests (group F, store/auth/migration):
// - HB-1004 add. 237: catch blocks classified host throws with
//   a bare `instanceof KernelError`. When the host threw a
//   revoked Proxy value, the classification itself threw a
//   raw TypeError, replacing the structured verdict. The
//   auth-state sites were guarded in 3.0.23 (add. 214) and
//   are pinned here; the migration converter's readTarget /
//   readResult / probeTarget catches were still raw.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { MemoryCredsStore } from '../dist/esm/kernel/session/index.js'
import { applyMigration } from '../dist/esm/migration/index.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'
import { MemoryAuthKeyValueStore, makeAuthStateFromStore } from '../dist/esm/store/index.js'

const revoked = (target) => {
	const { proxy, revoke } = Proxy.revocable(target, {})
	revoke()
	return proxy
}
const revokedObject = () => revoked({})

const rejectsWithCode = async (promise, code) => {
	await assert.rejects(promise, (err) => {
		assert.ok(!(err instanceof TypeError), `expected a structured error, got raw TypeError: ${err.message}`)
		assert.equal(err.code, code)
		return true
	})
}

const genuineResult = async () => {
	const donor = new EngineSignalProvider(new InMemorySignalStore())
	const identity = await donor.identityKeyPair()
	const noise = await new EngineSignalProvider(new InMemorySignalStore()).identityKeyPair()
	const bundle = await donor.ownPreKeyBundle({ oneTimeCount: 1 })
	return {
		creds: {
			identityKey: { publicKey: identity.publicKey.slice(1), privateKey: identity.privateKey },
			noiseKey: { publicKey: noise.publicKey.slice(1), privateKey: noise.privateKey },
			registrationId: 1234
		},
		preKeys: bundle.preKeys.map((record) => ({
			keyId: record.keyId,
			keyPair: { publicKey: record.keyPair.publicKey.slice(1), privateKey: record.keyPair.privateKey }
		})),
		signedPreKey: {
			keyId: bundle.signedPreKey.keyId,
			keyPair: { publicKey: bundle.signedPreKey.keyPair.publicKey.slice(1), privateKey: bundle.signedPreKey.keyPair.privateKey },
			signature: bundle.signedPreKey.signature
		},
		sessions: [],
		peerIdentities: [],
		senderKeys: [],
		appStateSyncKeys: [],
		appStateSyncVersions: [],
		lidMappings: [],
		report: []
	}
}

test('HB-1004 add.237: a backend throwing a revoked value takes backend-failed, not a raw TypeError', async () => {
	const backend = {
		get: () => {
			throw revokedObject()
		},
		set: async () => undefined,
		delete: async () => undefined,
		list: async () => []
	}
	const auth = makeAuthStateFromStore(backend)
	await rejectsWithCode(auth.credsStore.load(), 'auth-state/backend-failed')
})

test('HB-1004 add.237: a backend list iterator throwing a revoked value takes corrupt-record', async () => {
	const backend = {
		get: async () => undefined,
		set: async () => undefined,
		delete: async () => undefined,
		list: () => ({
			[Symbol.iterator]() {
				return {
					next() {
						throw revokedObject()
					}
				}
			}
		})
	}
	const auth = makeAuthStateFromStore(backend)
	await rejectsWithCode(auth.clearAll(), 'auth-state/corrupt-record')
})

test('HB-1004 add.237: a targets getter throwing a revoked value takes migration/bad-targets', async () => {
	const result = await genuineResult()
	const targets = {
		get credsStore() {
			throw revokedObject()
		},
		signalStore: new InMemorySignalStore()
	}
	await rejectsWithCode(applyMigration(result, targets), 'migration/bad-targets')
})

test('HB-1004 add.237: a result getter throwing a revoked value takes migration/bad-result', async () => {
	const result = await genuineResult()
	Object.defineProperty(result, 'creds', {
		get() {
			throw revokedObject()
		}
	})
	await rejectsWithCode(
		applyMigration(result, { credsStore: new MemoryCredsStore(), signalStore: new InMemorySignalStore() }),
		'migration/bad-result'
	)
})

test('HB-1004 add.237: an emptiness probe throwing a revoked value takes migration/bad-targets', async () => {
	const result = await genuineResult()
	const signalStore = new InMemorySignalStore()
	signalStore.loadIdentity = () => {
		throw revokedObject()
	}
	await rejectsWithCode(applyMigration(result, { credsStore: new MemoryCredsStore(), signalStore }), 'migration/bad-targets')
})

test('HB-1004 add.237: control — the genuine result still applies cleanly', async () => {
	const result = await genuineResult()
	const credsStore = new MemoryCredsStore()
	const signalStore = new InMemorySignalStore()
	const summary = await applyMigration(result, { credsStore, signalStore })
	assert.equal(summary.preKeys, 1)
	assert.ok(await credsStore.load())
})
