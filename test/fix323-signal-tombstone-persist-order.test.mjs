// fix323-signal-tombstone-persist-order.test.mjs — Batch
// 3.0.23 regression tests (group E, signal):
// - HB-627 add. 10: prune-tombstone persists were
//   fire-and-forget and unserialised — a slow earlier write
//   landed after a newer one and regressed a slot's
//   evictedThrough, so after a restart a pruned message read
//   as replayed-message instead of corrupt-skipped-key.
//   Persists now queue per address and snapshot the map when
//   their turn runs, so durable writes are monotonic.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const ADDRESS = '628111.1'
// Batch 3.0.25 (HB-627 add. 17): tombstone chainIds are
// canonical public keys; this fixture is the canonical
// spelling of 0x05 || u for u = 9 (the base point).
const CHAIN = Buffer.from(Uint8Array.from([0x05, 9, ...new Array(31).fill(0)])).toString('base64')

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

test('HB-627 add. 10: a slow tombstone persist cannot regress a newer slot', async () => {
	const base = new InMemorySignalStore()
	let saves = 0
	const landed = []
	const store = wrapStore(base, {
		saveSessionPruneTombstones: async (address, tombstones) => {
			saves += 1
			// The first persist is slow; the second is fast.
			// Unserialised, the slow first write lands last and
			// overwrites the newer list with its older snapshot.
			if (saves === 1) await sleep(120)
			await base.saveSessionPruneTombstones(address, tombstones)
			landed.push(tombstones.map((t) => t.evictedThrough))
		}
	})
	const provider = new EngineSignalProvider(store)

	provider['noteSessionPruneEvictions'](ADDRESS, [{ chainId: CHAIN, evictedThrough: 8, wholeChain: false }])
	provider['noteSessionPruneEvictions'](ADDRESS, [{ chainId: CHAIN, evictedThrough: 218, wholeChain: false }])
	await sleep(400)

	const durable = await base.loadSessionPruneTombstones(ADDRESS)
	assert.equal(durable.length, 1)
	assert.equal(
		durable[0].evictedThrough,
		218,
		'the durable slot holds the newer eviction, not the slow write\u2019s older snapshot'
	)
	// Writes land in merge order: no landed write ever carries
	// a slot behind an earlier landed write.
	for (let i = 1; i < landed.length; i += 1) {
		assert.ok(landed[i][0] >= landed[i - 1][0], `write ${i} regressed the slot`)
	}

	// A restart over the same store hydrates the newer slot:
	// the classification the tombstone exists for survives.
	const restarted = new EngineSignalProvider(store)
	const hydrated = await restarted['sessionPruneTombstonesFor'](ADDRESS)
	assert.equal(hydrated.get(CHAIN).evictedThrough, 218)
})

test('HB-627 add. 10 control: sequential persists still land in order', async () => {
	const base = new InMemorySignalStore()
	const provider = new EngineSignalProvider(wrapStore(base))
	provider['noteSessionPruneEvictions'](ADDRESS, [{ chainId: CHAIN, evictedThrough: 3, wholeChain: true }])
	await sleep(50)
	provider['noteSessionPruneEvictions'](ADDRESS, [{ chainId: CHAIN, evictedThrough: 5, wholeChain: false }])
	await sleep(50)
	const durable = await base.loadSessionPruneTombstones(ADDRESS)
	assert.equal(durable[0].evictedThrough, 5)
	assert.equal(durable[0].wholeChain, true, 'merges only widen, never narrow')
})
