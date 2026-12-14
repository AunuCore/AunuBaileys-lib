// fix323-signal-closed-zero-precheck.test.mjs — Batch 3.0.23
// regression tests (group E, signal):
// - HB-636 add. 32: an archived clone entry carrying
//   closed=0 (a record the load guard refuses) read as an
//   OPEN participant in the decrypt pre-check, and its
//   key-deleted clone of the live receiving chain vetoed
//   genuine messages as signal/invalid-ciphertext before the
//   load guard could answer signal/corrupt-session. Any
//   out-of-domain closed flag now silences the whole
//   pre-check and hands the record to the load guard.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { SignalError } from '../dist/esm/kernel/errors.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const A_PEER = '628111'
const B_PEER = '628222'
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

// Clone the open entry beside itself: same chains, the
// receiving chain's key material deleted, its own base key
// so the record shape stays loadable, and the given closed
// stamp.
const withClone = (genuine, closed) => {
	const record = JSON.parse(genuine)
	const open = Object.values(record._sessions).find((entry) => entry.indexInfo.closed === -1)
	assert.ok(open, 'the genuine record holds an open entry to clone')
	const clone = JSON.parse(JSON.stringify(open))
	const cloneBaseKey = Buffer.alloc(33)
	cloneBaseKey[0] = 0x05
	cloneBaseKey.fill(0x09, 1)
	clone.indexInfo.baseKey = cloneBaseKey.toString('base64')
	clone.indexInfo.closed = closed
	delete clone.pendingPreKey
	for (const chain of Object.values(clone._chains)) {
		if (chain.chainType === 2) delete chain.chainKey.key
	}
	record._sessions[clone.indexInfo.baseKey] = clone
	return JSON.stringify(record)
}

test('HB-636 add. 32: a closed=0 clone cannot veto a genuine message; the load guard answers corrupt-session', async () => {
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
	const reply = await b.encryptForPeer(A_PEER, enc.encode('reply'))
	await a.decryptFromPeer(B_PEER, reply.kind, reply.body)
	const m1 = await a.encryptForPeer(B_PEER, enc.encode('m1'))
	assert.equal(m1.kind, 'msg')
	await b.decryptFromPeer(A_PEER, m1.kind, m1.body)
	const genuine = await bBase.loadSession(`${A_PEER}.1`)
	assert.ok(genuine)
	const m2 = await a.encryptForPeer(B_PEER, enc.encode('m2'))

	// C3 control (the HB-609 add. 52 shape): a genuinely
	// archived clone never vetoes the open session.
	planted = withClone(genuine, Date.now())
	assert.equal(dec.decode(await b.decryptFromPeer(A_PEER, 'msg', m2.body)), 'm2')

	// T3: the same clone stamped closed=0. Pre-fix the
	// pre-check read it as an open participant and its
	// key-deleted chain vetoed m2 as invalid-ciphertext.
	planted = withClone(genuine, 0)
	assert.equal(
		await codeOf(() => b.decryptFromPeer(A_PEER, 'msg', m2.body)),
		'signal/corrupt-session',
		'the load guard classifies the record; the pre-check draws no veto from it'
	)

	// C4: with the plant lifted the live record decrypts the
	// next genuine message (m2 was consumed by C3).
	planted = undefined
	const m3 = await a.encryptForPeer(B_PEER, enc.encode('m3'))
	assert.equal(dec.decode(await b.decryptFromPeer(A_PEER, 'msg', m3.body)), 'm3')
})
