// fix2154 (HB-1015 addendum 114): a Mongo write ack carrying
// lawful counts beside a definitive error field read as
// landed — a creds save resolved over a backend-declared
// failure, and a delete resolved while the record stayed
// stored. Both arms now take the write-failed verdict every
// other ack site takes. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { MongoKeyValueStore } from '../dist/esm/store/auth-state.js'

const storeWithAcks = (setAck, deleteAck) =>
	new MongoKeyValueStore({
		findOne: async () => null,
		updateOne: async () => setAck,
		deleteOne: async () => deleteAck,
		find: () => ({ toArray: async () => [] })
	})

test('fix2154 control: lawful Mongo set/delete acks still resolve', async () => {
	const store = storeWithAcks(
		{ acknowledged: true, matchedCount: 1, modifiedCount: 1 },
		{ acknowledged: true, deletedCount: 1 }
	)
	await store.set('k1', 'v')
	await store.delete('k1')

	const emptyError = storeWithAcks(
		{ acknowledged: true, matchedCount: 1, error: '' },
		{ acknowledged: true, deletedCount: 0, error: null }
	)
	await emptyError.set('k1', 'v')
	await emptyError.delete('k1')
})

test('fix2154: a Mongo set ack with counts beside an error refuses write-failed', async () => {
	for (const ack of [
		{ acknowledged: true, matchedCount: 1, modifiedCount: 1, error: 'write refused' },
		{ acknowledged: true, upsertedCount: 1, error: new Error('write refused') },
		{ acknowledged: false, matchedCount: 1 }
	]) {
		const store = storeWithAcks(ack, { acknowledged: true, deletedCount: 1 })
		await assert.rejects(store.set('k1', 'v'), (err) => err && err.code === 'auth-state/write-failed')
	}
})

test('fix2154: a Mongo delete ack with a count beside an error refuses write-failed', async () => {
	for (const ack of [
		{ acknowledged: true, deletedCount: 1, error: 'delete refused' },
		{ acknowledged: false, deletedCount: 1 }
	]) {
		const store = storeWithAcks({ acknowledged: true, matchedCount: 1 }, ack)
		await assert.rejects(store.delete('k1'), (err) => err && err.code === 'auth-state/write-failed')
	}
})

test('fix2154: a throwing error getter on a Mongo ack refuses instead of escaping raw', async () => {
	const ack = { acknowledged: true, matchedCount: 1 }
	Object.defineProperty(ack, 'error', {
		get() {
			throw new Error('getter boom')
		}
	})
	const store = storeWithAcks(ack, { acknowledged: true, deletedCount: 1 })
	await assert.rejects(store.set('k1', 'v'), (err) => err && err.code === 'auth-state/write-failed')
})
