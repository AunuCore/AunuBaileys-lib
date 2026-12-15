// fix324-signal-capture-rollback.test.mjs — Batch 3.0.24
// regression tests (group E, signal):
// - HB-660 add. 11: captureSessionRollback swallowed a
//   transient load failure whole (no retry, no host-seam
//   note), and rollbackSession then no-oped — exactly on
//   the fail-once shape where the capture read eats the
//   flake, the engine read succeeds, the session persists,
//   and the pin commit fails. The capture now retries
//   once, notes the failure, and fails closed with
//   store-failed before the engine can persist anything.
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

test('HB-660 add. 11: a fail-once capture read still rolls the persisted session back', async () => {
	const inner = new InMemorySignalStore()
	const flags = { failLoads: 0, failPinCommit: true }
	const a = new EngineSignalProvider(
		wrapStore(inner, {
			loadSession: async (address) => {
				if (flags.failLoads > 0) {
					flags.failLoads -= 1
					throw new Error('transient load boom')
				}
				return inner.loadSession(address)
			},
			savePeerIdentity: async (id, key) => {
				if (flags.failPinCommit) throw new Error('pin commit boom')
				return inner.savePeerIdentity(id, key)
			}
		})
	)
	const b = new EngineSignalProvider(new InMemorySignalStore())
	const bundle = await bundleOf(b)

	// The capture read eats the one transient failure; the
	// engine read succeeds, the session persists, and the
	// pin commit fails. Pre-fix the rollback never ran and
	// the session stayed persisted with no pin.
	flags.failLoads = 1
	assert.equal(await codeOf(() => a.processPeerBundle('628222', bundle)), 'signal/store-failed')
	assert.equal(await inner.loadSession('628222.1'), undefined, 'the failed bundle leaves no session behind')
	assert.equal(await inner.loadPeerIdentity('628222.1'), undefined)

	// With the store healthy the same bundle succeeds.
	flags.failPinCommit = false
	await a.processPeerBundle('628222', bundle)
	const message = await a.encryptForPeer('628222', enc.encode('after'))
	assert.equal(dec.decode(await b.decryptFromPeer('628111', message.kind, message.body)), 'after')
})

test('HB-660 add. 11: a capture read failing twice fails closed and notes the host seam', async () => {
	const inner = new InMemorySignalStore()
	const flags = { failLoads: 0 }
	let storeFailureNotes = 0
	const a = new EngineSignalProvider(
		wrapStore(inner, {
			loadSession: async (address) => {
				if (flags.failLoads > 0) {
					flags.failLoads -= 1
					throw new Error('transient load boom')
				}
				return inner.loadSession(address)
			}
		}),
		{
			onStoreFailure: () => {
				storeFailureNotes += 1
			}
		}
	)
	const b = new EngineSignalProvider(new InMemorySignalStore())
	const bundle = await bundleOf(b)

	flags.failLoads = 2
	assert.equal(await codeOf(() => a.processPeerBundle('628222', bundle)), 'signal/store-failed')
	assert.ok(storeFailureNotes >= 1, 'the capture failure is surfaced on the host seam')
	assert.equal(await inner.loadSession('628222.1'), undefined, 'the engine never persisted a session')
})
