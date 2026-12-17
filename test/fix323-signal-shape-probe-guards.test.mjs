// fix323-signal-shape-probe-guards.test.mjs — Batch 3.0.23
// regression tests (group E, signal):
// - HB-1004 add. 229: bare Array.isArray shape probes at
//   synchronous signal/memory-store sites threw a raw
//   TypeError on a revoked Proxy (IsArray runs the
//   getPrototypeOf trap), escaping the public API without a
//   code. The probes are now guarded (try → false), so each
//   site's structured refusal speaks.
// - HB-1004 add. 222 (engine-provider part): the same class
//   at the provider constructor's options/store probes,
//   ownPreKeyBundle's options probe, and the sender-key
//   state assert's skippedMessageKeys probe on the group
//   decrypt path.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const GROUP = '120363001@g.us'
const SENDER = '628111.1' // HB-729 add.47: holders are canonical peer ids
const enc = new TextEncoder()
const dec = new TextDecoder()

const codeOf = async (fn) => {
	try {
		await fn()
		return 'NO-THROW'
	} catch (err) {
		return err instanceof Error && typeof err.code === 'string' ? err.code : `RAW:${String(err)}`
	}
}
const codeOfSync = (fn) => {
	try {
		fn()
		return 'NO-THROW'
	} catch (err) {
		return err instanceof Error && typeof err.code === 'string' ? err.code : `RAW:${String(err)}`
	}
}

const revoked = (target) => {
	const { proxy, revoke } = Proxy.revocable(target, {})
	revoke()
	return proxy
}
const revokedObject = () => revoked({})
const revokedArray = () => revoked([])

const pub = (fill) => {
	const out = new Uint8Array(33)
	out[0] = 5
	out.fill(fill, 1)
	return out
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

const genuineSenderState = async () => {
	const sender = new EngineSignalProvider(new InMemorySignalStore())
	const receiverStore = new InMemorySignalStore()
	const receiver = new EngineSignalProvider(receiverStore)
	const { distributionMessage } = await sender.createGroupSession(GROUP)
	await receiver.processGroupDistribution(GROUP, SENDER, distributionMessage)
	const state = await receiverStore.loadSenderKeyState(`peer:${GROUP}:${SENDER}`)
	assert.ok(state)
	return { sender, state }
}

test('HB-1004 add. 229: revoked shape probes at memory-store sites answer structured invalid-record', async () => {
	const store = new InMemorySignalStore()
	const { state } = await genuineSenderState()

	const cases = [
		['savePreKey keyPair', () => store.savePreKey({ keyId: 1, keyPair: revokedObject() })],
		['saveSenderKeyState state', () => store.saveSenderKeyState('k', revokedObject())],
		[
			'saveSenderKeyState skippedMessageKeys',
			() => store.saveSenderKeyState('k', { ...state, skippedMessageKeys: revokedArray() })
		],
		[
			'saveSenderKeyState skipped entry',
			() => store.saveSenderKeyState('k', { ...state, skippedMessageKeys: [revokedObject()] })
		],
		['saveIdentity', () => store.saveIdentity(revokedObject())],
		['saveRetiredSenderKeyIds', () => store.saveRetiredSenderKeyIds('k', revokedArray())],
		['saveGroupSenderKeyHolders holders', () => store.saveGroupSenderKeyHolders(GROUP, revokedObject())],
		[
			'saveGroupSenderKeyHolders list',
			() => store.saveGroupSenderKeyHolders(GROUP, { keyId: 1, holders: revokedArray() })
		],
		['saveSessionPruneTombstones', () => store.saveSessionPruneTombstones('628111.1', revokedArray())]
	]
	for (const [label, run] of cases) {
		assert.equal(await codeOf(run), 'signal/invalid-record', label)
	}

	// Controls: the same sites with a plain wrong shape give
	// the same verdict, and a healthy save still lands.
	assert.equal(await codeOf(() => store.saveRetiredSenderKeyIds('k', 42)), 'signal/invalid-record')
	await store.saveSenderKeyState('k', state)
	assert.ok(await store.loadSenderKeyState('k'))
})

test('HB-1004 add. 229: the InMemorySignalStore constructor probe answers a structured refusal', () => {
	// A revoked options object cannot answer its own shape:
	// the structured invalid-options verdict, never the raw
	// IsArray throw.
	assert.equal(codeOfSync(() => new InMemorySignalStore(revokedObject())), 'config/invalid-options')
	assert.equal(codeOfSync(() => new InMemorySignalStore(42)), 'config/invalid-options')
	assert.ok(new InMemorySignalStore())
})

test('HB-1004 add. 222: provider constructor and ownPreKeyBundle probes answer structured invalid-argument', async () => {
	const store = new InMemorySignalStore()
	assert.equal(codeOfSync(() => new EngineSignalProvider(store, revokedObject())), 'signal/invalid-argument')
	assert.equal(codeOfSync(() => new EngineSignalProvider(revokedObject())), 'signal/invalid-argument')
	assert.equal(codeOfSync(() => new EngineSignalProvider(store, 42)), 'signal/invalid-argument')

	const provider = new EngineSignalProvider(store)
	assert.equal(await codeOf(() => provider.ownPreKeyBundle(revokedObject())), 'signal/invalid-argument')
	assert.equal(await codeOf(() => provider.ownPreKeyBundle(42)), 'signal/invalid-argument')
	const bundle = await provider.ownPreKeyBundle({ oneTimeCount: 1 })
	assert.equal(bundle.preKeys.length, 1)
})

test('HB-1004 add. 222: a revoked skippedMessageKeys in stored sender state answers corrupt-sender-key-state', async () => {
	const { sender, state } = await genuineSenderState()
	const envelope = await sender.encryptForGroup(GROUP, enc.encode('guarded'))

	const base = new InMemorySignalStore()
	const store = wrapStore(base, {
		loadSenderKeyState: async (key) =>
			key.startsWith('peer:') ? { ...state, skippedMessageKeys: revokedArray() } : base.loadSenderKeyState(key)
	})
	const receiver = new EngineSignalProvider(store)
	assert.equal(
		await codeOf(() => receiver.decryptFromGroup(GROUP, SENDER, envelope)),
		'signal/corrupt-sender-key-state'
	)

	// Control: the genuine state decrypts.
	const healthy = new EngineSignalProvider(wrapStore(base, {
		loadSenderKeyState: async (key) => (key.startsWith('peer:') ? state : base.loadSenderKeyState(key))
	}))
	assert.equal(dec.decode(await healthy.decryptFromGroup(GROUP, SENDER, envelope)), 'guarded')
})

test('HB-1004 add. 229: the provider group-holders list probe answers structured invalid-argument', async () => {
	const provider = new EngineSignalProvider(new InMemorySignalStore())
	assert.equal(
		await codeOf(() => provider.saveGroupSenderKeyHolders(GROUP, { keyId: 1, holders: revokedArray() })),
		'signal/invalid-argument'
	)
	assert.equal(
		await codeOf(() => provider.saveGroupSenderKeyHolders(GROUP, { keyId: 1, holders: 42 })),
		'signal/invalid-argument'
	)
	await provider.saveGroupSenderKeyHolders(GROUP, { keyId: 1, holders: [SENDER] })
	const loaded = await provider.loadGroupSenderKeyHolders(GROUP)
	assert.deepEqual(loaded.holders, [SENDER])
	void pub
})
