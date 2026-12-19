// fix1522 — HB-1043 addendum 49: credsStore.clear()
// deleted on the per-collection chains with no epoch
// bump, so a creds save issued after the creds delete
// landed (while the pairing-window delete was still
// in flight) chained onto a settled tail and survived
// the clear it was issued inside. The clear now takes
// clearAll's epoch discipline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { generateX25519KeyPair, normalizeCredentials } from '../dist/esm/kernel/session/index.js'
import { makeAuthStateFromStore, MemoryAuthKeyValueStore } from '../dist/esm/store/auth-state.js'

const pair = () => {
	const kp = generateX25519KeyPair()
	return { public: kp.publicKey.toString('base64'), private: kp.privateKey.toString('base64') }
}
const creds = (reg) => normalizeCredentials({ identityKey: pair(), noiseKey: pair(), registrationId: reg })

test('a save issued inside the clear window refuses cleared and does not survive', async () => {
	const inner = new MemoryAuthKeyValueStore()
	let gate = null
	const backend = {
		get: (k) => inner.get(k),
		set: (k, v) => inner.set(k, v),
		delete: (k) => (gate && k.endsWith('pairing-window') ? gate.promise.then(() => inner.delete(k)) : inner.delete(k)),
		list: (p) => inner.list(p)
	}
	const auth = makeAuthStateFromStore(backend)
	try {
		await auth.credsStore.save(creds(42))
		let release
		gate = { promise: new Promise((r) => { release = r }) }
		const clearP = auth.credsStore.clear()
		clearP.catch(() => {})
		// Wait until the creds delete has landed (the
		// pairing-window delete is still gated).
		for (let i = 0; i < 200 && (await inner.list('')).some((k) => k.endsWith('creds')); i += 1) {
			await new Promise((r) => setImmediate(r))
		}

		assert.equal((await inner.list('')).some((k) => k.endsWith('creds')), false)
		const saveP = auth.credsStore.save(creds(43))
		saveP.catch(() => {})
		await new Promise((r) => setImmediate(r))
		release()
		await clearP
		await assert.rejects(() => saveP, (err) => err?.code === 'auth-state/cleared')
		assert.equal(await auth.credsStore.load(), undefined)
		// The store works again after the clear.
		await auth.credsStore.save(creds(44))
		assert.equal((await auth.credsStore.load())?.registrationId, 44)
	} finally {
		auth.dispose()
	}
})
