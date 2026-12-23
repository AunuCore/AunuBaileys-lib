// fix310-1684-group-encrypt-inflight-save-abandon-rollback.test.mjs
// HB-1059 addendum 14 (fix1684, batch 3.1.0 item 16):
// encryptForGroupLocked persisted the chain advance with a bare
// store save guarded only by the pre-save abandonment
// checkpoint. A save already in flight when the caller's wait
// expired landed with the iteration advanced while the
// envelope was discarded by the race — one sender-key
// iteration burned per timed-out encrypt, until receivers
// refuse the chain as too far ahead. The encrypt now snapshots
// the pre-encrypt state and registers an abandon rollback
// before the save, like the group decrypt (addendum 7).

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const GROUP = '120363123456789@g.us'
const enc = new TextEncoder()
const dec = new TextDecoder()
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const settle = async (promise) => {
	try {
		return { ok: true, value: await promise }
	} catch (err) {
		return { ok: false, code: err?.code ?? `RAW:${String(err)}` }
	}
}
const envelopeIteration = (envelope) => JSON.parse(dec.decode(envelope)).iteration

class SlowStore extends InMemorySignalStore {
	constructor() {
		super()
		this.saveSenderKeyDelayMs = 0
	}

	async saveSenderKeyState(stateKey, state) {
		if (this.saveSenderKeyDelayMs > 0) await sleep(this.saveSenderKeyDelayMs)
		return super.saveSenderKeyState(stateKey, state)
	}
}

test('HB-1059 addendum 14: an in-flight group-encrypt save landing after abandonment burns no iteration', async () => {
	const controlStore = new SlowStore()
	const control = new EngineSignalProvider(controlStore, { operationTimeoutMs: 5000 })
	await control.createGroupSession(GROUP)
	const c1 = await control.encryptForGroup(GROUP, enc.encode('c1'))
	const c2 = await control.encryptForGroup(GROUP, enc.encode('c2'))
	assert.deepEqual([envelopeIteration(c1), envelopeIteration(c2)], [0, 1], 'control: fast saves advance 0,1')

	const store = new SlowStore()
	await new EngineSignalProvider(store, { operationTimeoutMs: 5000 }).identityKeyPair()
	const provider = new EngineSignalProvider(store, { operationTimeoutMs: 50 })
	await provider.createGroupSession(GROUP)

	store.saveSenderKeyDelayMs = 250
	const t1 = await settle(provider.encryptForGroup(GROUP, enc.encode('t1')))
	assert.equal(t1.ok, false)
	assert.equal(t1.code, 'signal/lock-timeout', 'treatment: the caller still times out')
	await sleep(600)
	store.saveSenderKeyDelayMs = 0
	const storedAfter = await store.loadSenderKeyState(`own:${GROUP}`)
	assert.equal(storedAfter?.iteration, 0, 'treatment: the landed advance was rolled back to the pre-encrypt iteration')

	const t2 = await settle(provider.encryptForGroup(GROUP, enc.encode('t2')))
	assert.equal(t2.ok, true)
	assert.equal(envelopeIteration(t2.value), 0, 'treatment: the retry re-derives the same iteration')

	store.saveSenderKeyDelayMs = 250
	const t3 = await settle(provider.encryptForGroup(GROUP, enc.encode('t3')))
	assert.equal(t3.code, 'signal/lock-timeout')
	await sleep(600)
	store.saveSenderKeyDelayMs = 0
	const storedAfter2 = await store.loadSenderKeyState(`own:${GROUP}`)
	assert.equal(storedAfter2?.iteration, 1, 'treatment: a second timed-out encrypt burns nothing either')
	const t4 = await settle(provider.encryptForGroup(GROUP, enc.encode('t4')))
	assert.equal(t4.ok, true)
	assert.equal(envelopeIteration(t4.value), 1)
})
