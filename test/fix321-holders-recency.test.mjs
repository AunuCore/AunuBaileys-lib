// Fix 3.0.21 regression tests — HB-1046 addendum 2: the holders of
// an active group were evicted silently because a load hit did not
// refresh recency in the provider cache or the in-memory store.
// Holders are saved once and only read on every send, so write-order
// eviction dropped exactly the most active groups first, and the
// departure-detection baseline vanished with them.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const HOLDERS = { keyId: 7, holders: ['628111.1', '628222.1'] }

test('HB-1046 add. 2: in-memory store load hits refresh holder recency past the cap', async () => {
	const store = new InMemorySignalStore()
	await store.saveGroupSenderKeyHolders('group-active', HOLDERS)
	// Churn a full cap of other groups, loading the active group on
	// every iteration exactly like a send does.
	for (let index = 0; index < 1_000; index += 1) {
		await store.saveGroupSenderKeyHolders(`group-churn-${index}`, { keyId: 1, holders: ['628333.1'] })
		assert.ok(await store.loadGroupSenderKeyHolders('group-active'), `active holders lost at churn ${index}`)
	}

	assert.deepEqual(await store.loadGroupSenderKeyHolders('group-active'), HOLDERS)
})

test('HB-1046 add. 2: provider cache load hits refresh holder recency past the cap', async () => {
	const store = new InMemorySignalStore()
	const provider = new EngineSignalProvider(store)
	await provider.saveGroupSenderKeyHolders('group-active', HOLDERS)
	for (let index = 0; index < 1_000; index += 1) {
		await provider.saveGroupSenderKeyHolders(`group-churn-${index}`, { keyId: 1, holders: ['628333.1'] })
		assert.ok(await provider.loadGroupSenderKeyHolders('group-active'), `active holders lost at churn ${index}`)
	}

	assert.deepEqual(await provider.loadGroupSenderKeyHolders('group-active'), HOLDERS)
	// The durable slot must survive too: a restarted provider over
	// the same store still finds the active group's baseline.
	const restarted = new EngineSignalProvider(store)
	assert.deepEqual(await restarted.loadGroupSenderKeyHolders('group-active'), HOLDERS)
})

test('HB-1046 add. 2 control: a group never loaded during churn is still evicted', async () => {
	const store = new InMemorySignalStore()
	await store.saveGroupSenderKeyHolders('group-idle', HOLDERS)
	for (let index = 0; index < 1_000; index += 1) {
		await store.saveGroupSenderKeyHolders(`group-churn-${index}`, { keyId: 1, holders: ['628333.1'] })
	}

	assert.equal(await store.loadGroupSenderKeyHolders('group-idle'), undefined)
})
