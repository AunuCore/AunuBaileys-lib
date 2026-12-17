// fix324-store-fingerprint-framing.test.mjs — Batch 3.0.24
// regression tests (group F, store/auth/migration):
// - HB-759 add. 5: the rescue-hop fingerprint serialization
//   was type- and boundary-blind — boolean/null/undefined
//   all serialized as 'u:', and a string holding the
//   separator text serialized identically to the split form
//   (holders ["a,s:b"] vs ["a","b"]). Two different records
//   shared a fingerprint, so a fresh reuse was misjudged a
//   rescue hop and its eviction notice was lost. Every node
//   now carries a type tag and a length frame.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { InMemorySignalStore } from '../dist/esm/signal/index.js'

const groupId = (index) => `12036300000000${String(index).padStart(4, '0')}@g.us`

test('HB-759 add.5: a fresh holders record does not fingerprint-collide with the evicted one — the reuse is notified', async () => {
	// Batch 3.0.27 (HB-729 add.47): holders are canonical peer
	// ids, so the separator-bearing holder of the original
	// add.5 collision is refused at the gate; the framing
	// property is exercised with canonical lists whose
	// boundaries differ.
	let notifications = 0
	const store = new InMemorySignalStore({
		onEvict: () => {
			notifications += 1
		}
	})
	for (let index = 0; index < 1000; index += 1) {
		await store.saveGroupSenderKeyHolders(groupId(index), { keyId: 1, holders: ['628111.1', '628222.2'] })
	}

	// Evicts group 0; its fingerprint is recorded for the
	// rescue judgement.
	await store.saveGroupSenderKeyHolders(groupId(1000), { keyId: 1, holders: ['628111.1', '628222.2'] })
	assert.equal(notifications, 1)

	await assert.rejects(
		() => store.saveGroupSenderKeyHolders(groupId(0), { keyId: 1, holders: ['628111.1,s:628222.2'] }),
		(err) => err && err.code === 'signal/invalid-record',
		'the separator-bearing holder never reaches the fingerprint'
	)

	// A FRESH record for group 0 whose holder list differs in
	// boundary and order: not a rescue hop, so the eviction it
	// causes (group 1) is notified.
	await store.saveGroupSenderKeyHolders(groupId(0), { keyId: 1, holders: ['628222.2', '628111.1'] })
	assert.equal(notifications, 2, 'the fresh reuse must be notified, not swallowed as a rescue hop')
	assert.deepEqual((await store.loadGroupSenderKeyHolders(groupId(0))).holders, ['628222.2', '628111.1'])
})

test('HB-759 add.5: control — a genuine rescue re-save (identical content) stays suppressed', async () => {
	let notifications = 0
	const store = new InMemorySignalStore({
		onEvict: () => {
			notifications += 1
		}
	})
	for (let index = 0; index < 1000; index += 1) {
		await store.saveGroupSenderKeyHolders(groupId(index), { keyId: 1, holders: ['628111.1', '628222.2'] })
	}

	await store.saveGroupSenderKeyHolders(groupId(1000), { keyId: 1, holders: ['628111.1', '628222.2'] })
	assert.equal(notifications, 1)
	// Identical content written back: a rescue hop — the
	// eviction it causes is counted but not re-notified.
	await store.saveGroupSenderKeyHolders(groupId(0), { keyId: 1, holders: ['628111.1', '628222.2'] })
	assert.equal(notifications, 1, 'the rescue hop stays suppressed')
	assert.ok(store.evictionCounts().senderKey >= 2, 'the rescue eviction still happened and was counted')
})
