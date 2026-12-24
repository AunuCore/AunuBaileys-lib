// fix2143 (HB-625 addendum 27): preKeyIds had no refusal
// judgement, so a definitive failed enumeration (false/null
// or a definitive record) read as signal/corrupt-pre-key,
// locking replenishment as if the inventory were corrupt.
// It now refuses signal/store-failed; a lawful enumeration
// and a genuinely corrupt answer keep their verdicts.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const providerAnswering = (answer) => {
	class AnsweringStore extends InMemorySignalStore {
		async preKeyIds() {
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
	test(`fix2143: a ${label} preKeyIds answer refuses store-failed`, async () => {
		await assert.rejects(providerAnswering(answer).generatePreKeys(100, 1), (err) => err.code === 'signal/store-failed')
	})
}

test('fix2143 control: an empty enumeration still generates', async () => {
	const preKeys = await providerAnswering([]).generatePreKeys(100, 1)
	assert.equal(preKeys.length, 1)
})

test('fix2143 control: a corrupt enumeration still reads corrupt-pre-key', async () => {
	await assert.rejects(providerAnswering('x').generatePreKeys(100, 1), (err) => err.code === 'signal/corrupt-pre-key')
})
