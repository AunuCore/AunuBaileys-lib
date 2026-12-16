// fix323-store-revoked-shape-guards.test.mjs — Batch 3.0.23
// regression tests (group F1, store/auth):
// - HB-1004 add. 214: bare Array.isArray shape probes on
//   the store/creds surface threw a raw TypeError on revoked
//   Proxies (IsArray runs the getPrototypeOf trap), escaping
//   without a code. The probes are guarded now — an
//   unprobeable value takes each site's structured verdict
//   (config/invalid-options, auth-state/invalid-record,
//   signal/invalid-record, session/bad-credentials).
// Fully offline.

import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { normalizeCredentials, snapshotCredentials } from '../dist/esm/kernel/session/creds.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'
import { MemoryAuthKeyValueStore, SingleFileKeyValueStore, SqlKeyValueStore, makeAuthStateFromStore } from '../dist/esm/store/index.js'

const revoked = (target) => {
	const { proxy, revoke } = Proxy.revocable(target, {})
	revoke()
	return proxy
}
const revokedObject = () => revoked({})
const revokedArray = () => revoked([])

const rejectsWithCode = async (promise, code) => {
	await assert.rejects(promise, (err) => {
		assert.ok(!(err instanceof TypeError), `expected a structured error, got raw TypeError: ${err.message}`)
		assert.equal(err.code, code)
		return true
	})
}
const throwsWithCode = (fn, code) => {
	assert.throws(fn, (err) => {
		assert.ok(!(err instanceof TypeError), `expected a structured error, got raw TypeError: ${err.message}`)
		assert.equal(err.code, code)
		return true
	})
}

const pair = await new EngineSignalProvider(new InMemorySignalStore()).identityKeyPair()

test('HB-1004 add.214: revoked options refuse structured at the auth-state factories', async () => {
	throwsWithCode(() => makeAuthStateFromStore(new MemoryAuthKeyValueStore(), revokedObject()), 'config/invalid-options')
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fix323-store-'))
	try {
		throwsWithCode(() => new SingleFileKeyValueStore(path.join(dir, 'auth.json'), revokedObject()), 'config/invalid-options')
	} finally {
		await fs.rm(dir, { recursive: true, force: true })
	}
})

test('HB-1004 add.214: revoked records refuse structured at the adapter saves', async () => {
	const auth = makeAuthStateFromStore(new MemoryAuthKeyValueStore())
	await rejectsWithCode(auth.signalStore.savePreKey(revokedObject()), 'auth-state/invalid-record')
	await rejectsWithCode(auth.signalStore.saveSignedPreKey(revokedObject()), 'auth-state/invalid-record')
	await rejectsWithCode(auth.signalStore.saveSenderKeyState('own:g', revokedObject()), 'auth-state/invalid-record')
	await rejectsWithCode(
		auth.signalStore.saveSenderKeyState('own:g', {
			keyId: 1,
			iteration: 0,
			chainKey: new Uint8Array(32).fill(1),
			signingPublicKey: pair.publicKey,
			skippedMessageKeys: revokedArray()
		}),
		'auth-state/invalid-record'
	)
	await rejectsWithCode(auth.signalStore.saveGroupSenderKeyHolders('g', revokedObject()), 'auth-state/invalid-record')
	await rejectsWithCode(
		auth.signalStore.saveGroupSenderKeyHolders('g', { keyId: 1, holders: revokedArray() }),
		'auth-state/invalid-record'
	)
	await rejectsWithCode(auth.signalStore.saveRetiredSenderKeyIds('own:g', revokedArray()), 'auth-state/invalid-record')
	await rejectsWithCode(auth.signalStore.saveSessionPruneTombstones('628111.1', revokedArray()), 'auth-state/invalid-record')
	await rejectsWithCode(auth.signalStore.saveIdentity(revokedObject()), 'auth-state/invalid-record')
})

test('HB-1004 add.214: revoked backend answers and throws refuse structured', async () => {
	// A backend answer revoked after crossing the promise
	// boundary (assimilation read its `then` while it was
	// still live) reaches the shape probe revoked: IsArray
	// throws there, and the probe must answer with the
	// site's corrupt-record verdict, not the raw TypeError.
	const revokingAnswer = (target, delay = 1) => {
		const { proxy, revoke } = Proxy.revocable(target, {})
		return {
			then(res) {
				res(proxy)
				// Revoke after the assimilation job res() queued
				// (it still reads the live proxy's `then`).
				// delay 1 lands before the backend wrap returns
				// the answer (its readability probe refuses);
				// delay 2 lands after the wrap, at the caller's
				// shape probe.
				if (delay === 1) {
					queueMicrotask(revoke)
				} else {
					queueMicrotask(() => queueMicrotask(revoke))
				}
			}
		}
	}
	const listingRevoking = {
		get: async () => undefined,
		set: async () => undefined,
		delete: async () => undefined,
		list: () => revokingAnswer([])
	}
	await rejectsWithCode(makeAuthStateFromStore(listingRevoking).signalStore.preKeyIds(), 'auth-state/backend-failed')

	const listingRevokingLate = {
		get: async () => undefined,
		set: async () => undefined,
		delete: async () => undefined,
		list: () => revokingAnswer([], 2)
	}
	// Batch 3.0.25 amendment (HB-1004 add. 264): the backend
	// wrap now assimilates the answer inside its own guard,
	// so even the late revoke lands inside the wrap and
	// answers backend-failed — the revoked answer never
	// reaches a caller shape probe as a record at all.
	await rejectsWithCode(makeAuthStateFromStore(listingRevokingLate).signalStore.preKeyIds(), 'auth-state/backend-failed')

	// A fully revoked answer cannot even cross the promise
	// boundary as a value (assimilation reads its `then`), so
	// it surfaces as the backend failure it is — structured,
	// never the raw TypeError.
	const listingRevoked = {
		get: async () => undefined,
		set: async () => undefined,
		delete: async () => undefined,
		list: async () => revokedArray()
	}
	await rejectsWithCode(makeAuthStateFromStore(listingRevoked).signalStore.preKeyIds(), 'auth-state/backend-failed')

	const throwingRevoked = {
		get: async () => {
			throw revokedObject()
		},
		set: async () => undefined,
		delete: async () => undefined,
		list: async () => []
	}
	await rejectsWithCode(makeAuthStateFromStore(throwingRevoked).signalStore.loadPreKey(1), 'auth-state/backend-failed')

	const sqlRevoked = new SqlKeyValueStore({ execute: async () => undefined, query: async () => revokedArray() }, 'sqlite')
	await rejectsWithCode(sqlRevoked.get('k'), 'auth-state/backend-failed')

	const sqlRevoking = new SqlKeyValueStore({ execute: async () => undefined, query: () => revokingAnswer([]) }, 'sqlite')
	await rejectsWithCode(sqlRevoking.get('k'), 'auth-state/backend-failed')

	const sqlRevokingLate = new SqlKeyValueStore({ execute: async () => undefined, query: () => revokingAnswer([], 2) }, 'sqlite')
	// Batch 3.0.25 amendment (HB-1004 add. 264): same
	// assimilation wrap as the listing case above — the
	// late revoke is caught inside the wrap.
	await rejectsWithCode(sqlRevokingLate.get('k'), 'auth-state/backend-failed')
	await rejectsWithCode(sqlRevokingLate.list(''), 'auth-state/backend-failed')
})

test('HB-1004 add.214: revoked inputs refuse structured at the memory store', async () => {
	throwsWithCode(() => new InMemorySignalStore(revokedObject()), 'config/invalid-options')
	const store = new InMemorySignalStore()
	await rejectsWithCode(store.saveSenderKeyState('own:g', revokedObject()), 'signal/invalid-record')
	await rejectsWithCode(store.saveRetiredSenderKeyIds('own:g', revokedArray()), 'signal/invalid-record')
	await rejectsWithCode(store.saveGroupSenderKeyHolders('g', revokedObject()), 'signal/invalid-record')
})

test('HB-1004 add.214: revoked credentials refuse structured at the creds boundary', () => {
	throwsWithCode(() => normalizeCredentials(revokedObject()), 'session/bad-credentials')
	throwsWithCode(() => snapshotCredentials(revokedObject()), 'session/bad-credentials')
	const rawPair = { public: pair.publicKey.slice(1), private: pair.privateKey }
	throwsWithCode(
		() => normalizeCredentials({ identityKey: revokedObject(), noiseKey: rawPair, registrationId: 1 }),
		'session/bad-credentials'
	)
	throwsWithCode(
		() => normalizeCredentials({ identityKey: rawPair, noiseKey: rawPair, registrationId: 1, appStateSyncKeys: revokedArray() }),
		'session/bad-credentials'
	)
})

test('HB-1004 add.214: null controls keep the same structured verdicts', async () => {
	throwsWithCode(() => makeAuthStateFromStore(new MemoryAuthKeyValueStore(), null), 'config/invalid-options')
	const auth = makeAuthStateFromStore(new MemoryAuthKeyValueStore())
	await rejectsWithCode(auth.signalStore.savePreKey(null), 'auth-state/invalid-record')
	throwsWithCode(() => normalizeCredentials(null), 'session/bad-credentials')
})
