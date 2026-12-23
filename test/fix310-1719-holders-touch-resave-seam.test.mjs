// fix1719 (HB-1044 addendum 16): the holders touch re-save swallowed
// its store failure — the departure baseline it exists to keep
// durable was lost across the next restart with no trace. The failed
// re-save now seams noteStoreFailure; the cache answer stands.
import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const GROUP = '120363123456789@g.us'

const codeOf = (err) => (err && typeof err.code === 'string' ? err.code : `NONE:${err?.constructor?.name ?? typeof err}`)
const settle = async (promise) => {
	try {
		return { ok: true, value: await promise }
	} catch (err) {
		return { ok: false, code: codeOf(err) }
	}
}

class HoldersFaultStore extends InMemorySignalStore {
	constructor() {
		super()
		this.evicted = false
		this.failResave = false
	}

	async loadGroupSenderKeyHolders(groupId) {
		if (this.evicted) return undefined
		return super.loadGroupSenderKeyHolders(groupId)
	}

	async saveGroupSenderKeyHolders(groupId, holders) {
		if (this.failResave) throw new Error('disk down')
		this.evicted = false
		return super.saveGroupSenderKeyHolders(groupId, holders)
	}
}

const runCase = async (failResave) => {
	const store = new HoldersFaultStore()
	const seamErrors = []
	const p1 = new EngineSignalProvider(store, {
		operationTimeoutMs: 5000,
		onStoreFailure: (err) => {
			seamErrors.push(err)
		}
	})
	const { keyId } = await p1.createGroupSession(GROUP)
	await p1.saveGroupSenderKeyHolders(GROUP, { keyId, holders: ['628111.0', '628222.0'] })
	store.evicted = true
	store.failResave = failResave
	const seamBefore = seamErrors.length
	const loaded = await settle(p1.loadGroupSenderKeyHolders(GROUP))
	const seamDuringTouch = seamErrors.slice(seamBefore)
	store.failResave = false
	const p2 = new EngineSignalProvider(store, { operationTimeoutMs: 5000 })
	const afterRestart = await settle(p2.loadGroupSenderKeyHolders(GROUP))
	return {
		loadedOk: loaded.ok && loaded.value !== undefined,
		seamDuringTouch,
		baselineAfterRestart: afterRestart.ok && afterRestart.value !== undefined && afterRestart.value.holders.length === 2
	}
}

test('fix1719 control: a landing re-save keeps the baseline across restart, no seam', async () => {
	const control = await runCase(false)
	assert.equal(control.loadedOk, true)
	assert.equal(control.seamDuringTouch.length, 0)
	assert.equal(control.baselineAfterRestart, true)
})

test('fix1719: a failing touch re-save seams store-failed with the groupId', async () => {
	const treatment = await runCase(true)
	assert.equal(treatment.loadedOk, true, 'the cache answer stands')
	assert.ok(treatment.seamDuringTouch.length > 0, 'the lost baseline must reach the host seam')
	assert.equal(treatment.seamDuringTouch[0].code, 'signal/store-failed')
	assert.equal(treatment.seamDuringTouch[0].context?.groupId, GROUP)
	assert.equal(treatment.baselineAfterRestart, false)
})
