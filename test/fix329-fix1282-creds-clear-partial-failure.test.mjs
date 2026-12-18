// fix1282 (HB-732 addendum 6): credsStore.clear() deleted
// creds then the pairing window sequentially with no per-key
// isolation — a failing first delete hid the window state, and
// a failing window delete left the old identity's spent budget
// stored. Both deletes are now attempted, failures reported
// after, clearAll's discipline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { MemoryAuthKeyValueStore, makeAuthStateFromStore } from '../dist/esm/store/auth-state.js'

const failingDeleteBackend = (failKey) => {
	const inner = new MemoryAuthKeyValueStore()
	return {
		inner,
		async get(key) { return inner.get(key) },
		async set(key, value) { return inner.set(key, value) },
		async delete(key) {
			if (key === failKey) throw new Error('delete down')
			return inner.delete(key)
		},
		async list(prefix) { return inner.list(prefix) }
	}
}

const seed = async (backend) => {
	await backend.set('default:creds', 'seeded')
	await backend.set('default:pairing-window', JSON.stringify({ attempts: 3, windowStartedAt: Date.now() }))
}

test('fix1282: a failing creds delete still attempts the pairing-window delete', async () => {
	const backend = failingDeleteBackend('default:creds')
	await seed(backend)
	const auth = makeAuthStateFromStore(backend)
	await assert.rejects(auth.credsStore.clear(), (err) => err?.code === 'auth-state/backend-failed')
	assert.equal(await backend.get('default:pairing-window'), undefined)
	auth.dispose()
})

test('fix1282: a failing window delete still lands the creds delete and reports', async () => {
	const backend = failingDeleteBackend('default:pairing-window')
	await seed(backend)
	const auth = makeAuthStateFromStore(backend)
	await assert.rejects(auth.credsStore.clear(), (err) => err?.code === 'auth-state/backend-failed')
	assert.equal(await backend.get('default:creds'), undefined)
	auth.dispose()
})

test('fix1282 control: a healthy clear removes both', async () => {
	const backend = new MemoryAuthKeyValueStore()
	await seed(backend)
	const auth = makeAuthStateFromStore(backend)
	await auth.credsStore.clear()
	assert.equal(await backend.get('default:creds'), undefined)
	assert.equal(await backend.get('default:pairing-window'), undefined)
	auth.dispose()
})
