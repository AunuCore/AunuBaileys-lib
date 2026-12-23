// fix311-1833 — HB-1015 addendum 45 (batch 3.1.1 group A):
// the adapter wrapper forwarded a host store's set/delete
// result unjudged, so a store answering false/null (its
// definitive "not written" verdict, the shape the bundled
// backends already refuse) resolved as stored while the
// record was silently lost. The wrapper now judges the
// ack: false/null is a structured write-failed, a void
// ack stays lawful. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { makeAuthStateFromStore } from '../dist/esm/store/auth-state.js'

const ackStore = (ack) => {
	const map = new Map()
	return {
		map,
		get: async (key) => map.get(key),
		set: async () => ack,
		delete: async () => ack,
		list: async (prefix) => [...map.keys()].filter((key) => key.startsWith(prefix))
	}
}

for (const ack of [false, null]) {
	test(`fix1833: a host store set ack of ${String(ack)} refuses write-failed`, async () => {
		const auth = makeAuthStateFromStore(ackStore(ack))
		await assert.rejects(
			auth.signalStore.saveRegistrationId(4242),
			(err) => err.code === 'auth-state/write-failed'
		)
		auth.dispose()
	})

	test(`fix1833: a host store delete ack of ${String(ack)} refuses write-failed`, async () => {
		const auth = makeAuthStateFromStore(ackStore(ack))
		await assert.rejects(
			auth.signalStore.removeMessageSecret('chat1', 'msg1'),
			(err) => err.code === 'auth-state/write-failed'
		)
		auth.dispose()
	})
}

test('fix1833 control: a storing host store with a void ack works as before', async () => {
	const map = new Map()
	const store = {
		get: async (key) => map.get(key),
		set: async (key, value) => {
			map.set(key, value)
		},
		delete: async (key) => {
			map.delete(key)
		},
		list: async (prefix) => [...map.keys()].filter((key) => key.startsWith(prefix))
	}
	const auth = makeAuthStateFromStore(store)
	await auth.signalStore.saveRegistrationId(4242)
	assert.equal(await auth.signalStore.loadRegistrationId(), 4242)
	auth.dispose()
})
