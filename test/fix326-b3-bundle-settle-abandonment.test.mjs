// fix326-b3-bundle-settle-abandonment.test.mjs — batch
// 3.0.26 B3 item 70 (HB-1059 addendum 6): a rotation bundle
// whose caller timed out still settled the publication
// state, so the rotated signed pre-key was never reported
// changed and never uploaded. Publication bookkeeping now
// lands only for a bundle the caller receives.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const codeOf = async (fn) => {
	try {
		await fn()
		return 'NO-THROW'
	} catch (err) {
		return err && typeof err.code === 'string' ? err.code : `RAW:${String(err)}`
	}
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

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

test('item 70: a timed-out rotation is reported changed by the next bundle', async () => {
	const base = new InMemorySignalStore()
	let armed = false
	const store = wrapStore(base, {
		saveSignedPreKey: async (record) => {
			if (armed) await sleep(30000)
			return base.saveSignedPreKey(record)
		}
	})
	const provider = new EngineSignalProvider(store, { operationTimeoutMs: 20000 })
	const first = await provider.ownPreKeyBundle({ oneTimeCount: 0 })
	armed = true
	assert.equal(
		await codeOf(() => provider.ownPreKeyBundle({ oneTimeCount: 0, rotateSignedPreKey: true })),
		'signal/lock-timeout',
		'the rotation caller times out while the mint persists'
	)
	await sleep(32000)
	armed = false
	const stored = await base.loadSignedPreKey()
	assert.ok(stored !== undefined && stored.keyId !== first.signedPreKey.keyId, 'the abandoned body did persist the rotation')
	const next = await provider.ownPreKeyBundle({ oneTimeCount: 0 })
	assert.equal(next.signedPreKeyChanged, true, 'the next bundle reports the unpublished rotation')
	assert.equal(next.signedPreKey.keyId, stored.keyId)
	const settled = await provider.ownPreKeyBundle({ oneTimeCount: 0 })
	assert.equal(settled.signedPreKeyChanged, false, 'once reported and received, the state settles')
})

test('item 70 control: a received rotation settles immediately', async () => {
	const provider = new EngineSignalProvider(new InMemorySignalStore())
	await provider.ownPreKeyBundle({ oneTimeCount: 0 })
	const rotated = await provider.ownPreKeyBundle({ oneTimeCount: 0, rotateSignedPreKey: true })
	assert.equal(rotated.signedPreKeyChanged, true)
	const next = await provider.ownPreKeyBundle({ oneTimeCount: 0 })
	assert.equal(next.signedPreKeyChanged, false)
})
