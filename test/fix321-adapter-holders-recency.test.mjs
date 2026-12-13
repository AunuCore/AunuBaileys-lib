// Fix 3.0.21 regression tests — HB-1046 addendum 3: the auth-state
// adapter evicted the holders of an active group silently because
// loadGroupSenderKeyHolders did not stamp write-order recency on a
// hit, unlike loadPeerIdentity beside it. Holders are saved once
// and read on every send, so the most active groups aged at the
// baseline and were evicted first.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { MemoryAuthKeyValueStore, makeAuthStateFromStore } from '../dist/esm/store/index.js'

const HOLDERS = { keyId: 7, holders: ['628111.1', '628222.1'] }

test('HB-1046 add. 3: adapter load hits keep an active group past the cap', async () => {
	const auth = makeAuthStateFromStore(new MemoryAuthKeyValueStore())
	const store = auth.signalStore
	await store.saveGroupSenderKeyHolders('group-active', HOLDERS)
	for (let index = 0; index < 1_000; index += 1) {
		await store.saveGroupSenderKeyHolders(`group-churn-${index}`, { keyId: 1, holders: ['628333.1'] })
		assert.ok(await store.loadGroupSenderKeyHolders('group-active'), `active holders lost at churn ${index}`)
	}

	assert.deepEqual(await store.loadGroupSenderKeyHolders('group-active'), HOLDERS)
})

test('HB-1046 add. 3 control: a group never loaded during churn is still evicted', async () => {
	const auth = makeAuthStateFromStore(new MemoryAuthKeyValueStore())
	const store = auth.signalStore
	await store.saveGroupSenderKeyHolders('group-idle', HOLDERS)
	for (let index = 0; index < 1_000; index += 1) {
		await store.saveGroupSenderKeyHolders(`group-churn-${index}`, { keyId: 1, holders: ['628333.1'] })
	}

	assert.equal(await store.loadGroupSenderKeyHolders('group-idle'), undefined)
})
