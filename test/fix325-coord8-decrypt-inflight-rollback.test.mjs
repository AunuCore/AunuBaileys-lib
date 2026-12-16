// fix325-coord8-decrypt-inflight-rollback.test.mjs —
// batch 3.0.25 COORD8 item 348 (HB-1059 addendum 4): a
// decrypt persist already past its abandonment
// checkpoint and in flight inside saveSession when
// the operation timeout won still landed — the
// ratchet advanced, the plaintext was discarded, and
// the redelivery answered replayed-message. Persist
// sites now register rollbacks restoring the
// pre-operation record, run on the same chain after
// settlement, so the redelivery decrypts fresh.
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

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test('item 348: a ratchet persist in flight at the timeout is rolled back; the redelivery decrypts', async () => {
	const inner = new InMemorySignalStore()
	const gate = { slowSave: false }
	const gatedStore = wrapStore(inner, {
		saveSession: async (address, serialized) => {
			if (gate.slowSave) await sleep(400)
			return inner.saveSession(address, serialized)
		}
	})
	const a = new EngineSignalProvider(gatedStore)
	const gated = new EngineSignalProvider(gatedStore, { operationTimeoutMs: 150 })
	const b = new EngineSignalProvider(new InMemorySignalStore())

	await a.processPeerBundle('628222', await bundleOf(b))
	const first = await a.encryptForPeer('628222', enc.encode('first'))
	assert.equal(dec.decode(await b.decryptFromPeer('628111', first.kind, first.body)), 'first')
	const m1 = await b.encryptForPeer('628111', enc.encode('m1-secret'))
	assert.equal(dec.decode(await a.decryptFromPeer('628222', m1.kind, m1.body)), 'm1-secret')
	const m2 = await b.encryptForPeer('628111', enc.encode('m2-secret'))

	// The persist passes its checkpoint, then saveSession
	// stalls past the 150ms wait: the caller times out
	// while the ratchet advance is still in flight.
	gate.slowSave = true
	assert.equal(await codeOf(() => gated.decryptFromPeer('628222', m2.kind, m2.body)), 'signal/lock-timeout')
	// Let the landing and the chain rollback settle.
	await sleep(900)
	gate.slowSave = false

	// Pre-fix the landed advance consumed the key and
	// this redelivery answered replayed-message.
	assert.equal(dec.decode(await a.decryptFromPeer('628222', m2.kind, m2.body)), 'm2-secret')
})

test('item 348: a pkmsg persist in flight at the timeout rolls back session and pre-key', async () => {
	const inner = new InMemorySignalStore()
	const gate = { slowSave: false }
	const gatedStore = wrapStore(inner, {
		saveSession: async (address, serialized) => {
			if (gate.slowSave) await sleep(400)
			return inner.saveSession(address, serialized)
		}
	})
	const a = new EngineSignalProvider(gatedStore)
	const gated = new EngineSignalProvider(gatedStore, { operationTimeoutMs: 150 })
	const b = new EngineSignalProvider(new InMemorySignalStore())

	await b.processPeerBundle('628111', await bundleOf(a))
	const m1 = await b.encryptForPeer('628111', enc.encode('pk-secret'))
	assert.equal(m1.kind, 'pkmsg')

	gate.slowSave = true
	assert.equal(await codeOf(() => gated.decryptFromPeer('628222', m1.kind, m1.body)), 'signal/lock-timeout')
	await sleep(900)
	gate.slowSave = false

	// The created session was removed and the one-time
	// pre-key restored, so the byte-identical redelivery
	// rebuilds the session and decrypts.
	assert.equal(dec.decode(await a.decryptFromPeer('628222', m1.kind, m1.body)), 'pk-secret')
})

test('item 348 control: a decrypt inside its wait still persists and answers replays as replays', async () => {
	const a = new EngineSignalProvider(new InMemorySignalStore())
	const b = new EngineSignalProvider(new InMemorySignalStore())
	await a.processPeerBundle('628222', await bundleOf(b))
	const first = await a.encryptForPeer('628222', enc.encode('first'))
	assert.equal(dec.decode(await b.decryptFromPeer('628111', first.kind, first.body)), 'first')
	const m1 = await b.encryptForPeer('628111', enc.encode('m1-secret'))
	assert.equal(dec.decode(await a.decryptFromPeer('628222', m1.kind, m1.body)), 'm1-secret')
	assert.equal(await codeOf(() => a.decryptFromPeer('628222', m1.kind, m1.body)), 'signal/replayed-message')
})
