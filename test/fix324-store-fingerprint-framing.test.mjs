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

test('HB-759 add.5: holders ["a,s:b"] do not fingerprint-collide with ["a","b"] — the fresh reuse is notified', async () => {
	let notifications = 0
	const store = new InMemorySignalStore({
		onEvict: () => {
			notifications += 1
		}
	})
	for (let index = 0; index < 1000; index += 1) {
		await store.saveGroupSenderKeyHolders(groupId(index), { keyId: 1, holders: ['a', 'b'] })
	}

	// Evicts group 0; its fingerprint is recorded for the
	// rescue judgement.
	await store.saveGroupSenderKeyHolders(groupId(1000), { keyId: 1, holders: ['a', 'b'] })
	assert.equal(notifications, 1)

	// A FRESH record for group 0 whose holder list differs —
	// under the unframed serialization it fingerprinted
	// identically to the evicted ["a","b"] record, was judged
	// a rescue hop, and the eviction it causes (group 1) went
	// unnotified.
	await store.saveGroupSenderKeyHolders(groupId(0), { keyId: 1, holders: ['a,s:b'] })
	assert.equal(notifications, 2, 'the fresh reuse must be notified, not swallowed as a rescue hop')
	assert.deepEqual((await store.loadGroupSenderKeyHolders(groupId(0))).holders, ['a,s:b'])
})

test('HB-759 add.5: control — a genuine rescue re-save (identical content) stays suppressed', async () => {
	let notifications = 0
	const store = new InMemorySignalStore({
		onEvict: () => {
			notifications += 1
		}
	})
	for (let index = 0; index < 1000; index += 1) {
		await store.saveGroupSenderKeyHolders(groupId(index), { keyId: 1, holders: ['a', 'b'] })
	}

	await store.saveGroupSenderKeyHolders(groupId(1000), { keyId: 1, holders: ['a', 'b'] })
	assert.equal(notifications, 1)
	// Identical content written back: a rescue hop — the
	// eviction it causes is counted but not re-notified.
	await store.saveGroupSenderKeyHolders(groupId(0), { keyId: 1, holders: ['a', 'b'] })
	assert.equal(notifications, 1, 'the rescue hop stays suppressed')
	assert.ok(store.evictionCounts().senderKey >= 2, 'the rescue eviction still happened and was counted')
})
