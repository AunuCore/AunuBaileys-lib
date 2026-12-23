// fix311-1834 — HB-1015 addendum 46 (batch 3.1.1 group A):
// SqlKeyValueStore discarded its execute() result — the
// one bundled backend not judging its write ack — so a
// client answering false/null (write refused) resolved
// set/delete as stored. Execute acks are now judged in
// set, delete and the table ensure: false/null is a
// structured write-failed, void and driver result
// objects stay lawful. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { SqlKeyValueStore } from '../dist/esm/store/auth-state.js'

const ackClient = (ack) => ({
	execute: async (sql) => (sql.startsWith('CREATE TABLE') ? undefined : ack),
	query: async () => []
})

for (const ack of [false, null]) {
	test(`fix1834: an execute ack of ${String(ack)} refuses set write-failed`, async () => {
		const store = new SqlKeyValueStore(ackClient(ack), 'sqlite')
		await assert.rejects(store.set('k1', 'v1'), (err) => err.code === 'auth-state/write-failed')
	})

	test(`fix1834: an execute ack of ${String(ack)} refuses delete write-failed`, async () => {
		const store = new SqlKeyValueStore(ackClient(ack), 'sqlite')
		await assert.rejects(store.delete('k1'), (err) => err.code === 'auth-state/write-failed')
	})
}

test('fix1834: a false CREATE TABLE ack refuses instead of wedging ready', async () => {
	const client = {
		execute: async () => false,
		query: async () => []
	}
	const store = new SqlKeyValueStore(client, 'sqlite')
	await assert.rejects(store.set('k1', 'v1'), (err) => err.code === 'auth-state/write-failed')
})

test('fix1834 control: void and driver-result acks store and load', async () => {
	const map = new Map()
	const client = {
		execute: async (sql, params) => {
			if (sql.startsWith('INSERT')) map.set(params[0], params[1])
			if (sql.startsWith('DELETE')) map.delete(params[0])
			return { rowsAffected: 1 }
		},
		query: async (sql, params) => (map.has(params[0]) ? [{ k: params[0], v: map.get(params[0]) }] : [])
	}
	const store = new SqlKeyValueStore(client, 'sqlite')
	await store.set('k1', 'v1')
	assert.equal(await store.get('k1'), 'v1')
	await store.delete('k1')
	assert.equal(await store.get('k1'), undefined)
})
