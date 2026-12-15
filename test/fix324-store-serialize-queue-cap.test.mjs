// fix324-store-serialize-queue-cap.test.mjs — Batch 3.0.24
// regression tests (group F, store/auth/migration):
// - HB-1059 add. 1: the adapter's per-collection
//   serialization queue had no depth cap — behind a stalled
//   backend, 999 saves queued silently (unbounded promise
//   retention, no signal to callers). The queue is now
//   capped at 500 pending writes per collection (the apply
//   queue's precedent); past the cap a save refuses
//   structured at issue time with auth-state/queue-full.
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

test('HB-1059 add.1: saves past the queue depth cap refuse structured while the backend is stalled', async () => {
	const data = new Map()
	let releaseGate
	const gate = new Promise((resolve) => {
		releaseGate = resolve
	})
	let gated = true
	const backend = {
		get: async (key) => data.get(key),
		set: async (key, value) => {
			if (gated) await gate
			data.set(key, value)
		},
		delete: async (key) => {
			data.delete(key)
		},
		list: async (prefix) => [...data.keys()].filter((key) => key.startsWith(prefix))
	}
	const auth = makeAuthStateFromStore(backend)

	const attempts = []
	for (let index = 0; index < 600; index += 1) {
		attempts.push(
			auth.signalStore.saveSession(`${10000 + index}.1`, SESSION_TEXT).then(
				() => 'resolved',
				(err) => err.code
			)
		)
	}

	// Let the refusals settle while the gate still holds the
	// accepted writes.
	await new Promise((resolve) => setTimeout(resolve, 50))
	const settled = []
	for (const attempt of attempts) {
		settled.push(
			await Promise.race([
				attempt,
				new Promise((resolve) => {
					setTimeout(() => resolve('pending'), 0)
				})
			])
		)
	}

	const refused = settled.filter((outcome) => outcome === 'auth-state/queue-full')
	const pending = settled.filter((outcome) => outcome === 'pending')
	assert.equal(refused.length, 100, `exactly the saves past the 500 cap refuse, got ${refused.length}`)
	assert.equal(pending.length, 500, 'the first 500 writes stay queued behind the gate')

	gated = false
	releaseGate()
	const outcomes = await Promise.all(attempts)
	assert.equal(outcomes.filter((outcome) => outcome === 'resolved').length, 500, 'the queued writes land once the backend drains')
	assert.equal(outcomes.filter((outcome) => outcome === 'auth-state/queue-full').length, 100)

	// The queue drains back to zero depth: new saves work.
	await auth.signalStore.saveSession('20000.1', SESSION_TEXT)
	assert.equal(await auth.signalStore.loadSession('20000.1'), SESSION_TEXT)
})
