// fix326-b3-peer-session-info-closed.test.mjs — batch
// 3.0.26 B3 item 20 (HB-905 addendum 6): peerSessionInfo
// reported a live session beside a closed entry whose
// registrationId is outside the load guard's domain — the
// record encrypt/decrypt refuse as corrupt-session. Closed
// entries now answer to the cheap load-guard domain first.

import assert from 'node:assert/strict'
import test from 'node:test'

import { engine } from '../dist/esm/signal/engine-api.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const A_PEER = '628111'
const B_PEER = '628222'
const enc = new TextEncoder()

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

const rig = async (mutate) => {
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
	const genuine = await bBase.loadSession(`${A_PEER}.1`)
	assert.ok(genuine)
	const record = JSON.parse(genuine)
	if (mutate !== undefined) {
		mutate(record)
		planted = JSON.stringify(record)
	}
	return { b }
}

test('item 20 control: a healthy record reports its open session', async () => {
	const { b } = await rig()
	const info = await b.peerSessionInfo(A_PEER)
	assert.ok(info !== undefined && Number.isInteger(info.registrationId), 'healthy record reports INFO')
})

test('item 20: a closed entry with registrationId 0 answers unknown', async () => {
	const { b } = await rig((record) => {
		const open = Object.values(record._sessions).find((entry) => entry.indexInfo.closed === -1)
		assert.ok(open)
		const closedClone = JSON.parse(JSON.stringify(open))
		const otherBase = Buffer.from(engine.curve.generateKeyPair().pubKey).toString('base64')
		closedClone.indexInfo.baseKey = otherBase
		if (closedClone.pendingPreKey !== undefined) closedClone.pendingPreKey.baseKey = otherBase
		closedClone.indexInfo.closed = 1700000000000
		closedClone.registrationId = 0
		record._sessions[otherBase] = closedClone
	})
	assert.equal(await b.peerSessionInfo(A_PEER), undefined, 'the corrupt closed entry silences the report')
})

test('item 20: a closed entry whose baseKey is not its map key answers unknown', async () => {
	const { b } = await rig((record) => {
		const open = Object.values(record._sessions).find((entry) => entry.indexInfo.closed === -1)
		assert.ok(open)
		const closedClone = JSON.parse(JSON.stringify(open))
		const mapKey = Buffer.from(engine.curve.generateKeyPair().pubKey).toString('base64')
		closedClone.indexInfo.baseKey = Buffer.from(engine.curve.generateKeyPair().pubKey).toString('base64')
		if (closedClone.pendingPreKey !== undefined) closedClone.pendingPreKey.baseKey = closedClone.indexInfo.baseKey
		closedClone.indexInfo.closed = 1700000000000
		record._sessions[mapKey] = closedClone
	})
	assert.equal(await b.peerSessionInfo(A_PEER), undefined)
})
