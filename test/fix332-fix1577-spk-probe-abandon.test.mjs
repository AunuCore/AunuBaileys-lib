// fix332-fix1577 — batch 3.0.32 item 9 (HB-1059 addendum
// 13, run-3071): nextVerifiedEmptySignedPreKeyId probed a
// slow store with no abandon checkpoint — a rotation whose
// caller had already timed out kept probing to the
// enumeration cap, held the prekeys chain against the next
// operation, and then minted a zombie signed pre-key. The
// probe loop checkpoints abandonment before every store
// read, and the raw mint checkpoints again before its
// save. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const verdict = async (promise) => {
	try {
		const value = await promise
		return { ok: true, value }
	} catch (err) {
		return { ok: false, code: err && err.code ? err.code : 'none' }
	}
}

test('fix1577: an abandoned rotation stops probing and mints nothing', async () => {
	const scratch = new EngineSignalProvider(new InMemorySignalStore())
	const occupant = await scratch.generateSignedPreKey(999)
	class SlowSpkStore extends InMemorySignalStore {
		constructor() {
			super()
			this.probes = 0
		}
		async loadSignedPreKey(id) {
			if (id !== undefined && id >= 2) {
				this.probes += 1
				await sleep(2)
				if (id <= 401) return { keyId: id, keyPair: occupant.keyPair, signature: occupant.signature }
			}
			return super.loadSignedPreKey(id)
		}
	}
	const store = new SlowSpkStore()
	const provider = new EngineSignalProvider(store, { operationTimeoutMs: 60 })
	const keepalive = setInterval(() => {}, 25)
	try {
		let bootstrapped = false
		for (let attempt = 0; attempt < 20 && !bootstrapped; attempt += 1) {
			const v = await verdict(provider.identityKeyPair())
			bootstrapped = v.ok
		}
		assert.equal(bootstrapped, true)
		const before = await store.loadSignedPreKey()
		store.probes = 0
		const rotation = await verdict(provider.ownPreKeyBundle({ oneTimeCount: 1, rotateSignedPreKey: true }))
		assert.equal(rotation.ok, false)
		assert.equal(rotation.code, 'signal/lock-timeout')
		// The next operation must not queue behind a zombie
		// probe loop.
		const second = await verdict(provider.generatePreKeys(5000, 1))
		assert.equal(second.ok, true, `the next operation must run, got ${second.code}`)
		await sleep(300)
		assert.ok(store.probes < 401, `probing must stop at abandonment, got ${store.probes} probes`)
		const after = await store.loadSignedPreKey()
		assert.equal(after.keyId, before.keyId, 'no zombie signed pre-key is minted')
	} finally {
		clearInterval(keepalive)
	}
})

test('fix1577 control: a healthy rotation mints the next signed pre-key', async () => {
	const healthy = new EngineSignalProvider(new InMemorySignalStore(), { operationTimeoutMs: 60000 })
	await healthy.identityKeyPair()
	const rotation = await verdict(healthy.ownPreKeyBundle({ oneTimeCount: 1, rotateSignedPreKey: true }))
	assert.equal(rotation.ok, true)
	assert.equal(rotation.value.signedPreKey.keyId, 2)
	assert.equal(rotation.value.signedPreKeyChanged, true)
})
