// fix325-e2-retired-heal-owed-cap.test.mjs — batch 3.0.25
// group E2 regression (item 262):
// - HB-695 addendum 15: retiredSlotHealOwed was the one
//   provider collection without the 1,000-key oldest-eviction
//   cap every sibling memo keeps. A store whose retired-id
//   slot reads back shape-corrupt and whose overwrite keeps
//   failing left one permanent owed entry per (group,
//   sender) pair — unbounded growth on a long-lived
//   provider, against invariant A. Marks now go through
//   noteRetiredSlotHealOwed, which evicts the oldest past
//   1,000; an evicted pair loses only its next heal attempt.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const GROUP = '120363001@g.us'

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
	...overrides
})

test('HB-695 addendum 15 (fix325-e2-retired-heal-owed-cap): a corrupt retired slot with a failing overwrite cannot grow the owed set past 1,000', async () => {
	const receiverStore = wrapStore(new InMemorySignalStore(), {
		loadRetiredSenderKeyIds: async () => 'corrupt-shape',
		saveRetiredSenderKeyIds: async () => {
			throw new Error('retired slot overwrite down')
		}
	})
	const receiver = new EngineSignalProvider(receiverStore)
	const sender = new EngineSignalProvider(new InMemorySignalStore())
	const { distributionMessage } = await sender.createGroupSession(GROUP)
	const owed = receiver['retiredSlotHealOwed']
	let firstKey
	for (let i = 0; i < 1005; i += 1) {
		await receiver.processGroupDistribution(GROUP, `628${10000 + i}`, distributionMessage)
		if (i === 0) firstKey = [...owed][0]
	}
	assert.equal(owed.size, 1000, `the owed set holds ${owed.size} keys, past its 1,000 cap`)
	assert.ok(firstKey !== undefined && !owed.has(firstKey), 'the oldest owed mark is the eviction victim')
	// The evicted pair still processes: its next distribution
	// lands on the in-memory list and re-marks the slot,
	// evicting the next oldest instead of growing the set.
	await receiver.processGroupDistribution(GROUP, '62810000', distributionMessage)
	assert.equal(owed.size, 1000, 're-marking an evicted pair keeps the set at its cap')
	assert.ok(owed.has(firstKey), 'the re-marked pair is owed again')
	assert.ok(receiver['retiredHydrated'].size <= 1000, 'the sibling hydration memo stays capped on the same run')
})

test('HB-695 addendum 15 (fix325-e2-retired-heal-owed-cap) (control): a successful overwrite still clears the owed mark', async () => {
	let saved
	const receiverStore = wrapStore(new InMemorySignalStore(), {
		loadRetiredSenderKeyIds: async () => (saved === undefined ? 'corrupt-shape' : saved),
		saveRetiredSenderKeyIds: async (stateKey, ids) => {
			saved = [...ids]
		}
	})
	const receiver = new EngineSignalProvider(receiverStore)
	const sender = new EngineSignalProvider(new InMemorySignalStore())
	const { distributionMessage } = await sender.createGroupSession(GROUP)
	await receiver.processGroupDistribution(GROUP, '62810000', distributionMessage)
	assert.equal(receiver['retiredSlotHealOwed'].size, 0, 'the landed overwrite clears the owed mark')
	assert.deepEqual(saved, [], 'the corrupt slot was overwritten with the merged in-memory list')
})
