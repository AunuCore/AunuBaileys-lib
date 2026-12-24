// fix2219 (HB-1044 addendum 25): a lawful group-holders
// snapshot whose nested arrays (holders, previousHolders,
// holderAccounts) carried a definitive field became the
// departure baseline. validateGroupHolders now judges the
// three arrays on both the save and load paths. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const GROUP = '120363001@g.us'
const HOLDER = '628111000001.0'
const ACCOUNT = '628111000001'

const withDefinitive = (list, field) => {
	const answer = [...list]
	if (field === 'error') answer.error = 'store unavailable'
	else answer.acknowledged = false
	return answer
}

const lawfulSnapshot = () => ({
	keyId: 1,
	holders: [HOLDER],
	previousHolders: [HOLDER],
	holderAccounts: [ACCOUNT]
})

const treatments = [
	['holders with error', (snapshot) => ({ ...snapshot, holders: withDefinitive(snapshot.holders, 'error') })],
	['previousHolders with acknowledged false', (snapshot) => ({ ...snapshot, previousHolders: withDefinitive(snapshot.previousHolders, 'acknowledged') })],
	['holderAccounts with error', (snapshot) => ({ ...snapshot, holderAccounts: withDefinitive(snapshot.holderAccounts, 'error') })]
]

for (const [label, mutate] of treatments) {
	test(`fix2219: saving holders with ${label} refuses invalid-argument`, async () => {
		const provider = new EngineSignalProvider(new InMemorySignalStore())
		await assert.rejects(provider.saveGroupSenderKeyHolders(GROUP, mutate(lawfulSnapshot())), (err) => err.code === 'signal/invalid-argument')
	})
}

test('fix2219: a loaded holders array with a definitive field is not trusted as the baseline', async () => {
	class AnsweringStore extends InMemorySignalStore {
		async loadGroupSenderKeyHolders() {
			return { ...lawfulSnapshot(), holders: withDefinitive([HOLDER], 'error') }
		}
	}
	const provider = new EngineSignalProvider(new AnsweringStore())
	const loaded = await provider.loadGroupSenderKeyHolders(GROUP)
	// The corrupt-baseline heal rotates and answers a fresh empty
	// baseline; the declared-failed list never becomes it.
	assert.deepEqual(loaded.holders, [])
})

test('fix2219 control: a plain snapshot still saves and loads back', async () => {
	const provider = new EngineSignalProvider(new InMemorySignalStore())
	await provider.saveGroupSenderKeyHolders(GROUP, lawfulSnapshot())
	const loaded = await provider.loadGroupSenderKeyHolders(GROUP)
	assert.deepEqual(loaded.holders, [HOLDER])
	assert.deepEqual(loaded.holderAccounts, [ACCOUNT])
})

test('fix2219 contrast: error-only holders keep their verdicts', async () => {
	const provider = new EngineSignalProvider(new InMemorySignalStore())
	await assert.rejects(provider.saveGroupSenderKeyHolders(GROUP, { ...lawfulSnapshot(), holders: { error: 'store unavailable' } }), (err) => err.code === 'signal/invalid-argument')
	class AnsweringStore extends InMemorySignalStore {
		async loadGroupSenderKeyHolders() {
			return { error: 'store unavailable' }
		}
	}
	await assert.rejects(new EngineSignalProvider(new AnsweringStore()).loadGroupSenderKeyHolders(GROUP), (err) => err.code === 'signal/store-failed')
})
