// fix2112 (HB-625 addendum 26): a definitive loadPreKeyHighWater
// answer (false/null, or a record with acknowledged:false / a
// non-empty error) read as signal/corrupt-pre-key, locking
// replenishment as if the stored mark were corrupt. It now
// refuses signal/store-failed; a stored mark and a genuinely
// corrupt value keep their verdicts. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const providerAnswering = (answer) => {
	class AnsweringStore extends InMemorySignalStore {
		async loadPreKeyHighWater() {
			return answer
		}
	}
	return new EngineSignalProvider(new AnsweringStore())
}

for (const [label, answer] of [
	['false', false],
	['null', null],
	['acknowledged-false record', { acknowledged: false }],
	['error record', { error: 'store unavailable' }]
]) {
	test(`fix2112: a ${label} high-water answer refuses store-failed`, async () => {
		await assert.rejects(providerAnswering(answer).generatePreKeys(100, 1), (err) => err.code === 'signal/store-failed')
	})
}

test('fix2112 control: a stored mark still generates above it', async () => {
	const store = new InMemorySignalStore()
	await store.savePreKeyHighWater(50)
	const provider = new EngineSignalProvider(store)
	const preKeys = await provider.generatePreKeys(100, 1)
	assert.equal(preKeys.length, 1)
})

test('fix2112 control: a corrupt stored value still reads corrupt-pre-key', async () => {
	await assert.rejects(providerAnswering('50').generatePreKeys(100, 1), (err) => err.code === 'signal/corrupt-pre-key')
})
