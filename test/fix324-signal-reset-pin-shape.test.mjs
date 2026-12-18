// fix324-signal-reset-pin-shape.test.mjs — Batch 3.0.24
// regression tests (group E, signal):
// - HB-570 add. 4: resetPeer snapshotted the pin by byte
//   shape alone (isBytes). A malformed pin (32 bytes) was
//   removed first, the session removal then failed, and
//   the rollback save refused the malformed snapshot —
//   pin gone, dead session alive, the half-reset the
//   snapshot existed to prevent. The snapshot is now
//   shape-validated before anything is removed: a pin
//   that cannot be restored through the save boundary
//   flips the removal order (session first), so a failed
//   reset leaves the pre-reset state whole.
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

test('HB-570 add. 4: a failed reset over a malformed pin leaves pin and session whole', async () => {
	const inner = new InMemorySignalStore()
	const flags = { malformedPin: false, failSessionRemoval: false, pinRemoved: false }
	const store = wrapStore(inner, {
		loadPeerIdentity: async (id) => {
			if (flags.malformedPin && !flags.pinRemoved) return new Uint8Array(32).fill(7)
			return inner.loadPeerIdentity(id)
		},
		removePeerIdentity: async (id) => {
			flags.pinRemoved = true
			return inner.removePeerIdentity(id)
		},
		removeSession: async (address) => {
			if (flags.failSessionRemoval) throw new Error('session removal boom')
			return inner.removeSession(address)
		}
	})
	const a = new EngineSignalProvider(store)
	const b = new EngineSignalProvider(new InMemorySignalStore())
	await a.processPeerBundle('628222', await bundleOf(b))
	const seed = await a.encryptForPeer('628222', enc.encode('seed'))
	assert.equal(dec.decode(await b.decryptFromPeer('628111', seed.kind, seed.body)), 'seed')

	// The stored pin slot now reads back malformed (32
	// bytes) and the session removal is about to fail once.
	flags.malformedPin = true
	flags.failSessionRemoval = true
	assert.equal(await codeOf(() => a.resetPeer('628222')), 'signal/reset-failed')
	// Pre-fix the pin was already removed here and its
	// rollback save refused the malformed snapshot.
	assert.equal(flags.pinRemoved, false, 'the pin must not be removed before the session removal succeeds')
	assert.ok(await inner.loadSession('628222.0'), 'the session is still stored')

	// The retry completes the reset: session and pin both go.
	flags.failSessionRemoval = false
	await a.resetPeer('628222')
	assert.equal(flags.pinRemoved, true)
	assert.equal(await inner.loadSession('628222.0'), undefined)
	flags.malformedPin = false
	assert.equal(await inner.loadPeerIdentity('628222.0'), undefined)

	// Recovery works: a fresh bundle builds a session again.
	await a.processPeerBundle('628222', await bundleOf(b))
	const again = await a.encryptForPeer('628222', enc.encode('again'))
	assert.equal(dec.decode(await b.decryptFromPeer('628111', again.kind, again.body)), 'again')
})

test('HB-570 add. 4 control: a valid pin still rolls back when the session removal fails', async () => {
	const inner = new InMemorySignalStore()
	const flags = { failSessionRemoval: true }
	const a = new EngineSignalProvider(
		wrapStore(inner, {
			removeSession: async (address) => {
				if (flags.failSessionRemoval) throw new Error('session removal boom')
				return inner.removeSession(address)
			}
		})
	)
	const b = new EngineSignalProvider(new InMemorySignalStore())
	await a.processPeerBundle('628222', await bundleOf(b))
	const pinBefore = await inner.loadPeerIdentity('628222.0')
	assert.ok(pinBefore)

	assert.equal(await codeOf(() => a.resetPeer('628222')), 'signal/reset-failed')
	assert.deepEqual([...(await inner.loadPeerIdentity('628222.0'))], [...pinBefore])
	assert.ok(await inner.loadSession('628222.0'))

	flags.failSessionRemoval = false
	await a.resetPeer('628222')
	assert.equal(await inner.loadPeerIdentity('628222.0'), undefined)
	assert.equal(await inner.loadSession('628222.0'), undefined)
})
