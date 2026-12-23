// fix313-1998-adapter-drain-primitive-ack.test.mjs — HB-1015
// addendum 89 (batch 3.1.3 item 328): the adapter drain judged
// only false/null acks; a primitive drain ack (0, '', 'ERR',
// true, NaN) or an array read as drained, so clearAll advanced
// ahead of the inner landing. Only void or a result object is
// lawful now.

import assert from 'node:assert/strict'
import test from 'node:test'

import { makeAuthStateFromStore } from '../dist/esm/store/auth-state.js'

const CHAT = '628111@s.whatsapp.net'
const SECRET = new Uint8Array(32).fill(7)
const PRIMITIVE_ACKS = [0, '', 'ERR', true, NaN, []]

const backendWithDrainAck = (drainAck) => {
	const entries = new Map()
	return {
		entries,
		get: async (key) => entries.get(key),
		set: async (key, value) => {
			entries.set(key, value)
		},
		delete: async (key) => {
			entries.delete(key)
		},
		list: async (prefix) => [...entries.keys()].filter((key) => key.startsWith(prefix)),
		drainBackendWrites: async () => drainAck
	}
}

test('a primitive or array drain ack refuses the clear with drain-failed', async () => {
	for (const ack of PRIMITIVE_ACKS) {
		const auth = makeAuthStateFromStore(backendWithDrainAck(ack))
		await auth.signalStore.saveMessageSecret(CHAT, 'M1', SECRET)
		// Let the tracked write's drain run and record its verdict.
		await new Promise((resolve) => setImmediate(resolve))
		await assert.rejects(auth.clearAll(), (err) => err && err.code === 'auth-state/drain-failed', `ack=${String(ack)}`)
		auth.dispose()
	}
})

test('control: void and object drain acks clear normally', async () => {
	for (const ack of [undefined, { drained: true }]) {
		const backend = backendWithDrainAck(ack)
		const auth = makeAuthStateFromStore(backend)
		await auth.signalStore.saveMessageSecret(CHAT, 'M1', SECRET)
		await new Promise((resolve) => setImmediate(resolve))
		await auth.clearAll()
		assert.equal(await auth.signalStore.loadMessageSecret(CHAT, 'M1'), undefined)
		auth.dispose()
	}
})
