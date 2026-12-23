// fix1716 (HB-1059 addendum 16): the one-time pre-key batch mint loop
// had no abandon checkpoint — after the caller timed out, the zombie
// loop kept minting and saving the whole batch, holding the prekeys
// chain while the next operation on it spent its own start deadline.
// The loop now checkpoints per iteration and stops at abandonment.
import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const codeOf = (err) => (err && typeof err.code === 'string' ? err.code : `NONE:${err?.constructor?.name ?? typeof err}`)
const settle = async (promise) => {
	try {
		return { ok: true, value: await promise }
	} catch (err) {
		return { ok: false, code: codeOf(err) }
	}
}

class SlowPreKeyStore extends InMemorySignalStore {
	constructor() {
		super()
		this.saveDelayMs = 0
		this.batchSaves = 0
	}

	async savePreKey(record) {
		if (record.keyId >= 500) this.batchSaves += 1
		if (this.saveDelayMs > 0) await sleep(this.saveDelayMs)
		return super.savePreKey(record)
	}
}

test('fix1716 control: a fast batch mints whole and the bundle mints above it', async () => {
	const store = new SlowPreKeyStore()
	const provider = new EngineSignalProvider(store, { operationTimeoutMs: 5000 })
	const gen = await settle(provider.generatePreKeys(500, 40))
	assert.equal(gen.ok, true)
	const bundle = await settle(provider.ownPreKeyBundle({ oneTimeCount: 3 }))
	assert.equal(bundle.ok, true)
	assert.equal(bundle.value.preKeys[0].keyId, 540)
})

test('fix1716: an abandoned batch mint stops instead of holding the prekeys chain', async () => {
	const store = new SlowPreKeyStore()
	await new EngineSignalProvider(store, { operationTimeoutMs: 5000 }).identityKeyPair()
	store.saveDelayMs = 30
	const provider = new EngineSignalProvider(store, { operationTimeoutMs: 100 })
	const gen = await settle(provider.generatePreKeys(500, 40))
	assert.equal(gen.ok, false)
	assert.equal(gen.code, 'signal/lock-timeout')
	// A zombie loop would mint and save all 40 keys within ~1.3 s
	// (30 ms per save). Wait well past that: with the checkpoint the
	// saves stop at the abandonment point instead.
	await sleep(1800)
	assert.ok(store.batchSaves < 40, `zombie mint continued to ${store.batchSaves}/40 saves`)
	assert.ok(store.batchSaves <= 10, `minting stopped at abandonment, got ${store.batchSaves} saves`)
	// State stays consistent: a fresh provider mints above whatever
	// partial inventory landed.
	store.saveDelayMs = 0
	const after = await settle(new EngineSignalProvider(store, { operationTimeoutMs: 5000 }).ownPreKeyBundle({ oneTimeCount: 3 }))
	assert.equal(after.ok, true)
	assert.ok(after.value.preKeys[0].keyId >= 500)
})
