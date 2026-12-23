// fix313-1977-sql-adapter-primitive-write-ack.test.mjs —
// HB-1015 addendum 84 (batch 3.1.3 item 307): SQL execute and
// the adapter set/delete judged only false/null write acks;
// every other primitive (0, '', 'ERR', true, NaN) and arrays
// resolved as stored. Only void or a result object is lawful
// now, at all three sites.

import assert from 'node:assert/strict'
import test from 'node:test'

import { makeAuthStateFromStore, SqlKeyValueStore } from '../dist/esm/store/auth-state.js'

const PRIMITIVE_ACKS = [0, '', 'ERR', true, NaN, []]
const CHAT = '628111@s.whatsapp.net'
const SECRET = new Uint8Array(32).fill(7)

test('SQL set/delete refuse primitive and array acks', async () => {
	for (const ack of PRIMITIVE_ACKS) {
		const client = { execute: async () => ack, query: async () => [] }
		const store = new SqlKeyValueStore(client, 'sqlite')
		await assert.rejects(store.set('k', 'v'), (err) => err && err.code === 'auth-state/write-failed', `ack=${String(ack)}`)
	}
	for (const ack of PRIMITIVE_ACKS) {
		// CREATE answers void so the DELETE ack itself is judged.
		let calls = 0
		const client = {
			execute: async () => {
				calls += 1
				return calls === 1 ? undefined : ack
			},
			query: async () => []
		}
		const store = new SqlKeyValueStore(client, 'sqlite')
		await assert.rejects(store.delete('k'), (err) => err && err.code === 'auth-state/write-failed', `ack=${String(ack)}`)
	}
})

test('control: SQL void and driver-object acks stay lawful', async () => {
	for (const ack of [undefined, { changes: 1 }]) {
		const client = { execute: async () => ack, query: async () => [] }
		const store = new SqlKeyValueStore(client, 'sqlite')
		await store.set('k', 'v')
		await store.delete('k')
	}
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

test('adapter set refuses primitive and array acks', async () => {
	for (const ack of PRIMITIVE_ACKS) {
		const auth = makeAuthStateFromStore(backendWith(ack, undefined))
		await assert.rejects(
			auth.signalStore.saveMessageSecret(CHAT, 'M1', SECRET),
			(err) => err && err.code === 'auth-state/write-failed',
			`ack=${String(ack)}`
		)
		auth.dispose()
	}
})

test('adapter delete refuses primitive and array acks', async () => {
	for (const ack of PRIMITIVE_ACKS) {
		const backend = backendWith(undefined, ack)
		const auth = makeAuthStateFromStore(backend)
		await auth.signalStore.saveMessageSecret(CHAT, 'M1', SECRET)
		await assert.rejects(
			auth.signalStore.removeMessageSecret(CHAT, 'M1'),
			(err) => err && err.code === 'auth-state/write-failed',
			`ack=${String(ack)}`
		)
		auth.dispose()
	}
})

test('control: adapter void and object acks stay lawful', async () => {
	for (const ack of [undefined, { ok: true }]) {
		const auth = makeAuthStateFromStore(backendWith(ack, ack))
		await auth.signalStore.saveMessageSecret(CHAT, 'M1', SECRET)
		assert.deepEqual(await auth.signalStore.loadMessageSecret(CHAT, 'M1'), SECRET)
		await auth.signalStore.removeMessageSecret(CHAT, 'M1')
		assert.equal(await auth.signalStore.loadMessageSecret(CHAT, 'M1'), undefined)
		auth.dispose()
	}
})
