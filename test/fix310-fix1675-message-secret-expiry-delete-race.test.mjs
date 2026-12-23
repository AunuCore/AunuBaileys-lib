// fix1675 (HB-913 addendum 6): the adapter's message-secret
// expiry delete was queued from a read taken outside the
// collection chain — a fresh save landing between that read
// and the queued delete was removed by the stale verdict.
// The delete now re-reads inside the chain and drops the
// record only while it is still expired.

import assert from 'node:assert/strict'
import test from 'node:test'

import { MemoryAuthKeyValueStore, makeAuthStateFromStore } from '../dist/esm/store/auth-state.js'

const secretOld = new Uint8Array(32).fill(0x11)
const secretNew = new Uint8Array(32).fill(0x22)
const settle = async () => {
	for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve))
}

class GatedStore extends MemoryAuthKeyValueStore {
	constructor() {
		super()
		this.gateKey = null
		this.gated = false
		this.release = null
		this.gatePromise = new Promise((resolve) => {
			this.release = resolve
		})
	}
	async get(key) {
		if (this.gateKey === key && !this.gated) {
			this.gated = true
			const value = await super.get(key)
			await this.gatePromise
			return value
		}
		return super.get(key)
	}
}

test('fix1675: an expired load completing before the fresh save keeps the fresh secret', async () => {
	const auth = makeAuthStateFromStore(new MemoryAuthKeyValueStore())
	await auth.signalStore.saveMessageSecret('chatA', 'msg1', secretOld, 1000)
	assert.equal(await auth.signalStore.loadMessageSecret('chatA', 'msg1'), undefined)
	await auth.signalStore.saveMessageSecret('chatA', 'msg1', secretNew, Date.now() + 3_600_000)
	assert.deepEqual(await auth.signalStore.loadMessageSecret('chatA', 'msg1'), secretNew)
})

test('fix1675: the expiry delete does not remove a fresh re-save landed during the load', async () => {
	const store = new GatedStore()
	const auth = makeAuthStateFromStore(store)
	// fix1800: a past-expiry save no longer stores a corpse,
	// so the expired record this race judges is seeded
	// straight into the backend (a pre-fix/foreign record).
	store.gateKey = 'default:message-secret:chatA:msg1'
	await store.set(store.gateKey, `1000.${Buffer.from(secretOld).toString('base64')}`)

	const loadPromise = auth.signalStore.loadMessageSecret('chatA', 'msg1')
	for (let i = 0; i < 1000 && !store.gated; i += 1) await new Promise((resolve) => setImmediate(resolve))
	assert.equal(store.gated, true)

	await auth.signalStore.saveMessageSecret('chatA', 'msg1', secretNew, Date.now() + 3_600_000)
	store.release()
	const loadResult = await loadPromise
	await settle()

	assert.deepEqual(await auth.signalStore.loadMessageSecret('chatA', 'msg1'), secretNew)
	assert.ok(loadResult === undefined || Buffer.from(loadResult).equals(Buffer.from(secretNew)))
})
