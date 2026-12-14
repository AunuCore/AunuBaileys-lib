// fix323-signal-revoked-function-verdicts.test.mjs — Batch
// 3.0.23 regression tests (group E, signal):
// - HB-1004 add. 223 (engine-provider part): the
//   onStoreFailure verdict used typeof === 'function', which
//   accepts a revoked callable proxy — the seam was dead
//   from construction while the host believed store failures
//   were being reported. The verdict now probes liveness
//   (getPrototypeOf), and the same probe guards the store
//   slots the constructor validates.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const GROUP = '120363001@g.us'
const SENDER = '628111'
const enc = new TextEncoder()
const dec = new TextDecoder()

const codeOfSync = (fn) => {
	try {
		fn()
		return 'NO-THROW'
	} catch (err) {
		return err instanceof Error && typeof err.code === 'string' ? err.code : `RAW:${String(err)}`
	}
}

const revokedFunction = () => {
	const { proxy, revoke } = Proxy.revocable(() => {}, {})
	revoke()
	return proxy
}

const wrapStore = (base, overrides = {}) => ({
	loadIdentity: () => base.loadIdentity(),
	saveIdentity: (id) => base.saveIdentity(id),
	loadRegistrationId: () => base.loadRegistrationId(),
	saveRegistrationId: (id) => base.saveRegistrationId(id),
	loadPreKey: (id) => base.loadPreKey(id),
	savePreKey: (r) => base.savePreKey(r),
	removePreKey: (id) => base.removePreKey(id),
	preKeyIds: () => base.preKeyIds(),
	loadSignedPreKey: (id) => base.loadSignedPreKey(id),
	saveSignedPreKey: (r) => base.saveSignedPreKey(r),
	signedPreKeyIds: () => base.signedPreKeyIds(),
	loadPreKeyHighWater: () => base.loadPreKeyHighWater(),
	savePreKeyHighWater: (m) => base.savePreKeyHighWater(m),
	loadSession: (a) => base.loadSession(a),
	saveSession: (a, s) => base.saveSession(a, s),
	removeSession: (a) => base.removeSession(a),
	sessionAddresses: () => base.sessionAddresses(),
	loadPeerIdentity: (i) => base.loadPeerIdentity(i),
	savePeerIdentity: (i, k) => base.savePeerIdentity(i, k),
	removePeerIdentity: (i) => base.removePeerIdentity(i),
	peerIdentityIds: () => base.peerIdentityIds(),
	loadRetiredSenderKeyIds: (k) => base.loadRetiredSenderKeyIds(k),
	saveRetiredSenderKeyIds: (k, ids) => base.saveRetiredSenderKeyIds(k, ids),
	loadSenderKeyState: (k) => base.loadSenderKeyState(k),
	saveSenderKeyState: (k, s) => base.saveSenderKeyState(k, s),
	loadGroupSenderKeyHolders: (g) => base.loadGroupSenderKeyHolders(g),
	saveGroupSenderKeyHolders: (g, h) => base.saveGroupSenderKeyHolders(g, h),
	loadSessionPruneTombstones: (a) => base.loadSessionPruneTombstones(a),
	saveSessionPruneTombstones: (a, t) => base.saveSessionPruneTombstones(a, t),
	...overrides
})

test('HB-1004 add. 223: a revoked onStoreFailure seam is refused at construction', () => {
	const store = new InMemorySignalStore()
	assert.equal(
		codeOfSync(() => new EngineSignalProvider(store, { onStoreFailure: revokedFunction() })),
		'signal/invalid-argument'
	)
	assert.equal(
		codeOfSync(() => new EngineSignalProvider(store, { onStoreFailure: 42 })),
		'signal/invalid-argument'
	)
	assert.ok(new EngineSignalProvider(store, { onStoreFailure: () => {} }))
})

test('HB-1004 add. 223: revoked store slots are refused at construction', () => {
	const base = new InMemorySignalStore()
	assert.equal(
		codeOfSync(() => new EngineSignalProvider(wrapStore(base, { loadSession: revokedFunction() }))),
		'signal/invalid-argument',
		'a required slot'
	)
	assert.equal(
		codeOfSync(() => new EngineSignalProvider(wrapStore(base, { loadPreKeyHighWater: revokedFunction() }))),
		'signal/invalid-argument',
		'an optional slot'
	)
	assert.ok(new EngineSignalProvider(wrapStore(base)))
})

test('HB-1004 add. 223 control: a live seam receives the store failure it exists for', async () => {
	const sender = new EngineSignalProvider(new InMemorySignalStore())
	const base = new InMemorySignalStore()
	let failSave = false
	const failures = []
	const receiver = new EngineSignalProvider(
		wrapStore(base, {
			saveSenderKeyState: async (key, state) => {
				if (failSave) throw new Error('disk went away')
				return base.saveSenderKeyState(key, state)
			}
		}),
		{ onStoreFailure: (err) => failures.push(err.code) }
	)
	const { distributionMessage } = await sender.createGroupSession(GROUP)
	await receiver.processGroupDistribution(GROUP, SENDER, distributionMessage)
	const envelope = await sender.encryptForGroup(GROUP, enc.encode('seam check'))

	failSave = true
	// The plaintext is won despite the failing post-decrypt
	// save, and the live seam hears about the failure.
	assert.equal(dec.decode(await receiver.decryptFromGroup(GROUP, SENDER, envelope)), 'seam check')
	assert.deepEqual(failures, ['signal/store-failed'])
})
