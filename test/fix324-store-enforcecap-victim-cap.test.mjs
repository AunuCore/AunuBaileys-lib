// fix324-store-enforcecap-victim-cap.test.mjs — Batch
// 3.0.24 regression tests (group F, store/auth/migration):
// - HB-982 add. 121: enforceCap read each eviction victim's
//   stored value through a direct backend get that bypasses
//   the 8 MiB value funnel — a foreign oversize value under
//   a collection key was retained whole and sha256'd whole
//   for its rescue fingerprint. A value past the write cap
//   can never be one this store wrote (its fingerprint
//   could never match a legitimate rescue save), so only
//   in-cap values are retained now. The retained-hash work
//   is the observable: pre-fix the trim hashes the whole
//   oversize victim; post-fix it does not.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'
import { makeAuthStateFromStore } from '../dist/esm/store/index.js'

const genuineSessionText = async () => {
	const sa = new InMemorySignalStore()
	const sb = new InMemorySignalStore()
	const a = new EngineSignalProvider(sa)
	const b = new EngineSignalProvider(sb)
	const bundle = await b.ownPreKeyBundle({ oneTimeCount: 1 })
	await a.processPeerBundle('628222', {
		registrationId: await b.registrationId(),
		identityKey: (await b.identityKeyPair()).publicKey,
		signedPreKey: { keyId: bundle.signedPreKey.keyId, publicKey: bundle.signedPreKey.keyPair.publicKey, signature: bundle.signedPreKey.signature },
		oneTimePreKey: { keyId: bundle.preKeys[0].keyId, publicKey: bundle.preKeys[0].keyPair.publicKey }
	})
	await a.encryptForPeer('628222', new TextEncoder().encode('seed'))
	return sa.loadSession('628222.1')
}
const SESSION_TEXT = await genuineSessionText()

test('HB-982 add.121: an oversize victim value is not retained or hashed whole during the trim', async () => {
	const data = new Map()
	const backend = {
		get: async (key) => data.get(key),
		set: async (key, value) => {
			data.set(key, value)
		},
		delete: async (key) => {
			data.delete(key)
		},
		list: async (prefix) => [...data.keys()].filter((key) => key.startsWith(prefix))
	}
	// 256 MiB foreign value under the oldest session key —
	// far past the 8 MiB write cap this store enforces.
	const oversizeVictim = 'x'.repeat(256 * 1024 * 1024)
	for (let index = 0; index < 2000; index += 1) {
		const address = `${String(index).padStart(4, '0')}.1`
		data.set(`default:session:${address}`, index === 0 ? oversizeVictim : SESSION_TEXT)
	}

	let notifications = 0
	const auth = makeAuthStateFromStore(backend, {
		onEvict: () => {
			notifications += 1
		}
	})
	const startedAt = performance.now()
	await auth.signalStore.saveSession('9999.1', SESSION_TEXT)
	const elapsedMs = performance.now() - startedAt

	assert.equal(data.has('default:session:0000.1'), false, 'the oversize victim is still evicted')
	assert.equal(notifications, 1, 'the eviction is still notified')
	assert.ok(
		elapsedMs < 250,
		`the trim must not hash the 256 MiB victim whole (took ${elapsedMs.toFixed(0)}ms; hashing it costs several hundred ms)`
	)
})

test('HB-982 add.121: control — an in-cap victim still evicts and notifies', async () => {
	const data = new Map()
	const backend = {
		get: async (key) => data.get(key),
		set: async (key, value) => {
			data.set(key, value)
		},
		delete: async (key) => {
			data.delete(key)
		},
		list: async (prefix) => [...data.keys()].filter((key) => key.startsWith(prefix))
	}
	for (let index = 0; index < 2000; index += 1) {
		data.set(`default:session:${String(index).padStart(4, '0')}.1`, SESSION_TEXT)
	}

	let notifications = 0
	const auth = makeAuthStateFromStore(backend, {
		onEvict: () => {
			notifications += 1
		}
	})
	await auth.signalStore.saveSession('9999.1', SESSION_TEXT)
	assert.equal(data.has('default:session:0000.1'), false)
	assert.equal(notifications, 1)
	assert.equal(await auth.signalStore.loadSession('9999.1'), SESSION_TEXT)
})
