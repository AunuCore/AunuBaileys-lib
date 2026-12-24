// fix2085 (HB-1015 addendum 104): the auth-state write ack
// judgement accepted any result record, including one stating
// the write did not land ({acknowledged:false}, or a non-empty
// error field) — a refused write resolved as stored. Those
// definitive fields now refuse auth-state/write-failed at the
// SQL execute and adapter set/delete sites; void, acknowledged
// and empty-error records stay lawful. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { makeAuthStateFromStore, SqlKeyValueStore } from '../dist/esm/store/auth-state.js'

const CHAT = '628111@s.whatsapp.net'
const SECRET = new Uint8Array(32).fill(7)
const REFUSING = [{ acknowledged: false }, { error: 'disk full', changes: 0 }, { acknowledged: true, error: new Error('disk full') }]
const LAWFUL = [undefined, { changes: 1 }, { acknowledged: true }, { acknowledged: true, error: null }, { error: '' }]

test('fix2085: SQL set/delete refuse definitive-field ack records', async () => {
	for (const ack of REFUSING) {
		const client = { execute: async () => ack, query: async () => [] }
		const store = new SqlKeyValueStore(client, 'sqlite')
		await assert.rejects(store.set('k', 'v'), (err) => err && err.code === 'auth-state/write-failed')
	}
	for (const ack of REFUSING) {
		let calls = 0
		const client = {
			execute: async () => {
				calls += 1
				return calls === 1 ? undefined : ack
			},
			query: async () => []
		}
		const store = new SqlKeyValueStore(client, 'sqlite')
		await assert.rejects(store.delete('k'), (err) => err && err.code === 'auth-state/write-failed')
	}
})

test('fix2085: a throwing ack field getter refuses instead of escaping raw', async () => {
	const ack = {}
	Object.defineProperty(ack, 'acknowledged', {
		get() {
			throw new Error('boom')
		}
	})
	const client = { execute: async () => ack, query: async () => [] }
	const store = new SqlKeyValueStore(client, 'sqlite')
	await assert.rejects(store.set('k', 'v'), (err) => err && err.code === 'auth-state/write-failed')
})

const backendWith = (setAck, deleteAck) => {
	const entries = new Map()
	return {
		entries,
		get: async (key) => entries.get(key),
		set: async (key, value) => {
			entries.set(key, value)
			return setAck
		},
		delete: async (key) => {
			entries.delete(key)
			return deleteAck
		},
		list: async (prefix) => [...entries.keys()].filter((key) => key.startsWith(prefix))
	}
}

test('fix2085: adapter set/delete refuse definitive-field ack records', async () => {
	for (const ack of REFUSING) {
		const auth = makeAuthStateFromStore(backendWith(ack, undefined))
		await assert.rejects(
			auth.signalStore.saveMessageSecret(CHAT, 'M1', SECRET),
			(err) => err && err.code === 'auth-state/write-failed'
		)
		auth.dispose()
	}
	for (const ack of REFUSING) {
		const auth = makeAuthStateFromStore(backendWith(undefined, ack))
		await auth.signalStore.saveMessageSecret(CHAT, 'M1', SECRET)
		await assert.rejects(
			auth.signalStore.removeMessageSecret(CHAT, 'M1'),
			(err) => err && err.code === 'auth-state/write-failed'
		)
		auth.dispose()
	}
})

test('fix2085 control: void and lawful result records still resolve', async () => {
	for (const ack of LAWFUL) {
		const client = { execute: async () => ack, query: async () => [] }
		const store = new SqlKeyValueStore(client, 'sqlite')
		await store.set('k', 'v')
		await store.delete('k')
		const auth = makeAuthStateFromStore(backendWith(ack, ack))
		await auth.signalStore.saveMessageSecret(CHAT, 'M1', SECRET)
		assert.deepEqual(await auth.signalStore.loadMessageSecret(CHAT, 'M1'), SECRET)
		await auth.signalStore.removeMessageSecret(CHAT, 'M1')
		auth.dispose()
	}
})
