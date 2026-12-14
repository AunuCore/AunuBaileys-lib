// fix323-signal-group-encrypt-store-failed.test.mjs — Batch
// 3.0.23 regression tests (group E, signal):
// - HB-660 add. 10: a saveSenderKeyState failure inside
//   encryptForGroupLocked was folded into
//   signal/group-encrypt-failed; the mint and distribution
//   saves classify the same failure signal/store-failed, so
//   the host could not tell a transient store fault from a
//   broken chain. The encrypt persist now classifies
//   store-failed too, and the envelope stays withheld.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { SignalError } from '../dist/esm/kernel/errors.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const GROUP = '120363001@g.us'
const SENDER = '628111'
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

test('HB-660 add. 10: a group-encrypt persist failure is signal/store-failed and withholds the envelope', async () => {
	const base = new InMemorySignalStore()
	let failSave = false
	const store = wrapStore(base, {
		saveSenderKeyState: async (key, state) => {
			if (failSave) throw new Error('disk went away')
			return base.saveSenderKeyState(key, state)
		}
	})
	const sender = new EngineSignalProvider(store)
	const receiver = new EngineSignalProvider(new InMemorySignalStore())
	const { distributionMessage } = await sender.createGroupSession(GROUP)
	await receiver.processGroupDistribution(GROUP, SENDER, distributionMessage)

	failSave = true
	assert.equal(
		await codeOf(() => sender.encryptForGroup(GROUP, enc.encode('withheld'))),
		'signal/store-failed',
		'a store failure at the encrypt persist classifies store-failed, not group-encrypt-failed'
	)

	// The advanced chain never landed: the stored own state is
	// still at iteration 0, so the retry re-derives the same
	// iteration instead of burning it.
	const stored = await base.loadSenderKeyState(`own:${GROUP}`)
	assert.equal(stored.iteration, 0)

	failSave = false
	const envelope = await sender.encryptForGroup(GROUP, enc.encode('withheld'))
	assert.equal(dec.decode(await receiver.decryptFromGroup(GROUP, SENDER, envelope)), 'withheld')
})

test('HB-660 add. 10: a structured store refusal at the encrypt persist passes through unwrapped', async () => {
	const base = new InMemorySignalStore()
	let failSave = false
	const store = wrapStore(base, {
		saveSenderKeyState: async (key, state) => {
			if (failSave) throw new SignalError('invalid-record', 'the store refuses this record')
			return base.saveSenderKeyState(key, state)
		}
	})
	const sender = new EngineSignalProvider(store)
	await sender.createGroupSession(GROUP)

	failSave = true
	assert.equal(
		await codeOf(() => sender.encryptForGroup(GROUP, enc.encode('x'))),
		'signal/invalid-record',
		'an already-structured store verdict is not re-wrapped as store-failed'
	)
})
