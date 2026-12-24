// fix2389 (HB-627 addendum 43): a lawful prune-tombstone
// entry, its evictedRanges array, or a range entry carrying
// a definitive field, answered by the store at hydration,
// was accepted as a lawful prune classification — no
// onStoreFailure seam, no heal overwrite. It now drops like
// the error-only entry. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const ADDRESS = '628111.1'
const CHAIN = Buffer.from(Uint8Array.from([0x05, 9, ...new Array(31).fill(0)])).toString('base64')

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const lawfulEntry = () => ({
	chainId: CHAIN,
	evictedThrough: 1,
	wholeChain: false,
	evictedRanges: [{ from: 0, through: 1 }]
})

const hydrate = async (answer) => {
	const base = new InMemorySignalStore()
	let seam = 0
	let overwrites = 0
	let loads = 0
	const store = {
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
		loadSessionPruneTombstones: async () => {
			loads += 1
			return answer
		},
		saveSessionPruneTombstones: async () => {
			overwrites += 1
		}
	}
	const provider = new EngineSignalProvider(store, {
		onStoreFailure: () => {
			seam += 1
		}
	})
	const map = await provider['sessionPruneTombstonesFor'](ADDRESS)
	await sleep(50)
	return { map, seam, overwrites, loads }
}

test('fix2389 control: a plain lawful tombstone hydrates with no seam and no overwrite', async () => {
	const { map, seam, overwrites, loads } = await hydrate([lawfulEntry()])
	assert.equal(map.get(CHAIN).evictedThrough, 1)
	assert.equal(seam, 0)
	assert.equal(overwrites, 0)
	assert.equal(loads, 1)
})

test('fix2389: a definitive tombstone entry drops with seam and heal overwrite', async () => {
	const entry = lawfulEntry()
	entry.error = 'store unavailable'
	const { map, seam, overwrites } = await hydrate([entry])
	assert.equal(map.size, 0)
	assert.equal(seam, 1)
	assert.equal(overwrites, 1)
})

test('fix2389: a definitive evictedRanges array drops with seam and heal overwrite', async () => {
	const entry = lawfulEntry()
	entry.evictedRanges.acknowledged = false
	const { map, seam, overwrites } = await hydrate([entry])
	assert.equal(map.size, 0)
	assert.equal(seam, 1)
	assert.equal(overwrites, 1)
})

test('fix2389: a definitive evictedRanges entry drops with seam and heal overwrite', async () => {
	const entry = lawfulEntry()
	entry.evictedRanges = [{ from: 0, through: 1, errors: [{ message: 'store unavailable' }] }]
	const { map, seam, overwrites } = await hydrate([entry])
	assert.equal(map.size, 0)
	assert.equal(seam, 1)
	assert.equal(overwrites, 1)
})

test('fix2389 control: empty definitive fields on the entry and ranges stay lawful', async () => {
	const entry = lawfulEntry()
	entry.error = ''
	entry.evictedRanges.errors = []
	entry.evictedRanges[0].acknowledged = true
	const { map, seam, overwrites } = await hydrate([entry])
	assert.equal(map.get(CHAIN).evictedThrough, 1)
	assert.equal(seam, 0)
	assert.equal(overwrites, 0)
})

test('fix2389 contrast: an error-only entry keeps the drop, seam and heal verdict', async () => {
	const { map, seam, overwrites } = await hydrate([{ error: 'store unavailable' }])
	assert.equal(map.size, 0)
	assert.equal(seam, 1)
	assert.equal(overwrites, 1)
})
