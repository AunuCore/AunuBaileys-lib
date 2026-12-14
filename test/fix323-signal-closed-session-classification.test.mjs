// fix323-signal-closed-session-classification.test.mjs —
// Batch 3.0.23 regression tests (group E, signal):
// - HB-636 add. 31: a session record whose only entry carries
//   closed=0 took the encrypt pre-check's signal/no-session
//   verdict while the load guard refuses the same record as
//   signal/corrupt-session — the host rebuilt a session
//   instead of purging the corrupt record. One closed-flag
//   domain now serves both paths: only a positive stamp is a
//   closed entry, anything else falls through to the load
//   guard's corrupt-session.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { SignalError } from '../dist/esm/kernel/errors.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const A_PEER = '628111'
const B_PEER = '628222'
const enc = new TextEncoder()

const codeOf = async (fn) => {
	try {
		await fn()
		return 'NO-THROW'
	} catch (err) {
		return err instanceof SignalError ? err.code : `RAW:${String(err)}`
	}
}

const signedIdByProvider = new WeakMap()
const bundleFor = async (provider, preKeyStart = 500) => {
	const identity = await provider.identityKeyPair()
	const registrationId = await provider.registrationId()
	const signedId = (signedIdByProvider.get(provider) ?? 0) + 1
	signedIdByProvider.set(provider, signedId)
	const signed = await provider.generateSignedPreKey(signedId)
	const preKeys = await provider.generatePreKeys(preKeyStart, 1)
	const first = preKeys[0]
	assert.ok(first)
	return {
		registrationId,
		identityKey: identity.publicKey,
		signedPreKey: { keyId: signed.keyId, publicKey: signed.keyPair.publicKey, signature: signed.signature },
		oneTimePreKey: { keyId: first.keyId, publicKey: first.keyPair.publicKey }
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

// A genuine two-message session on bob's side, with bob's
// session loads routed through a plantable override (a host
// store without the bundled save mirror is how a closed=0
// record reaches the provider).
const plantedSession = async () => {
	const a = new EngineSignalProvider(new InMemorySignalStore())
	const bBase = new InMemorySignalStore()
	let planted
	const bStore = wrapStore(bBase, {
		loadSession: async (address) => (planted !== undefined ? planted : bBase.loadSession(address))
	})
	const b = new EngineSignalProvider(bStore)
	await a.processPeerBundle(B_PEER, await bundleFor(b))
	await b.processPeerBundle(A_PEER, await bundleFor(a, 600))
	const m0 = await a.encryptForPeer(B_PEER, enc.encode('m0'))
	await b.decryptFromPeer(A_PEER, m0.kind, m0.body)
	const m1 = await a.encryptForPeer(B_PEER, enc.encode('m1'))
	await b.decryptFromPeer(A_PEER, m1.kind, m1.body)
	const genuine = await bBase.loadSession(`${A_PEER}.1`)
	assert.ok(genuine)
	return {
		a,
		b,
		genuine,
		plant: (text) => {
			planted = text
		}
	}
}

const withClosed = (genuine, closed) => {
	const record = JSON.parse(genuine)
	for (const entry of Object.values(record._sessions)) {
		entry.indexInfo.closed = closed
	}
	return JSON.stringify(record)
}

test('HB-636 add. 31: closed=0 encrypts as corrupt-session, matching the load guard', async () => {
	const { b, genuine, plant } = await plantedSession()

	plant(withClosed(genuine, 0))
	assert.equal(
		await codeOf(() => b.encryptForPeer(A_PEER, enc.encode('x'))),
		'signal/corrupt-session',
		'closed=0 is a corrupt record, not a closed-only one'
	)

	// Other out-of-domain stamps take the same verdict.
	plant(withClosed(genuine, -2))
	assert.equal(await codeOf(() => b.encryptForPeer(A_PEER, enc.encode('x'))), 'signal/corrupt-session')
	plant(withClosed(genuine, 1.5))
	assert.equal(await codeOf(() => b.encryptForPeer(A_PEER, enc.encode('x'))), 'signal/corrupt-session')
})

test('HB-636 add. 31 controls: a positive close stamp stays no-session and the genuine record encrypts', async () => {
	const { b, genuine, plant } = await plantedSession()

	plant(withClosed(genuine, Date.now()))
	assert.equal(
		await codeOf(() => b.encryptForPeer(A_PEER, enc.encode('x'))),
		'signal/no-session',
		'a record of only genuinely closed entries is the no-session outcome'
	)

	plant(undefined)
	const ok = await b.encryptForPeer(A_PEER, enc.encode('still alive'))
	assert.equal(ok.kind, 'msg')
})
