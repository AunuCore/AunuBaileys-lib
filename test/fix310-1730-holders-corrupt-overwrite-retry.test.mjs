// fix310-1730-holders-corrupt-overwrite-retry.test.mjs —
// HB-1044 addendum 17 (batch 3.1.0 item 61): the corrupt
// holders slot overwrite after the healing rotation was a
// single attempt — a transient store failure left the slot
// corrupt, and every restart rotated the own chain again
// until a save happened to land. The overwrite now retries
// once before the seam, like retireReplacedSenderKeyId.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const GROUP = '120363@g.us'

class HoldersFaultStore extends InMemorySignalStore {
	constructor(failFirstSave) {
		super()
		this.failFirstSave = failFirstSave
		this.saveAttempts = 0
		this.corruptSlot = true
	}
	async loadGroupSenderKeyHolders() {
		if (this.corruptSlot) return { keyId: 'bad', holders: [] }
		return super.loadGroupSenderKeyHolders(...arguments)
	}
	async saveGroupSenderKeyHolders(group, holders) {
		this.saveAttempts += 1
		if (this.failFirstSave && this.saveAttempts === 1) throw new Error('disk down')
		this.corruptSlot = false
		return super.saveGroupSenderKeyHolders(group, holders)
	}
}

const runCase = async (failFirstSave) => {
	const store = new HoldersFaultStore(failFirstSave)
	let seamCalls = 0
	const options = {
		operationTimeoutMs: 10000,
		onStoreFailure: () => {
			seamCalls += 1
		}
	}
	const p1 = new EngineSignalProvider(store, options)
	await p1.createGroupSession(GROUP)
	const first = await p1.loadGroupSenderKeyHolders(GROUP)
	const seamAfterFirst = seamCalls
	const p2 = new EngineSignalProvider(store, options)
	const second = await p2.loadGroupSenderKeyHolders(GROUP)
	return {
		rotatedAgain: first?.keyId !== second?.keyId,
		saveAttempts: store.saveAttempts,
		seamAfterFirst
	}
}

test('control: a landing overwrite heals the slot in one attempt', async () => {
	const control = await runCase(false)
	assert.equal(control.rotatedAgain, false)
	assert.equal(control.saveAttempts, 1)
})

test('a transient overwrite failure retries and the restart does not rotate again', async () => {
	const treatment = await runCase(true)
	assert.equal(treatment.saveAttempts, 2, 'the overwrite is retried once')
	assert.equal(treatment.rotatedAgain, false, 'the healed slot survives the restart')
	assert.equal(treatment.seamAfterFirst, 1, 'only the corrupt verdict seams; the landed retry adds none')
})
