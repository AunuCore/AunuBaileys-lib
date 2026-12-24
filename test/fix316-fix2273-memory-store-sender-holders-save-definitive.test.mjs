// fix2273 (HB-625 addendum 33): a lawful sender-key state
// and a lawful holders snapshot whose nested bytes/arrays
// carried a definitive field were stored and read back as
// lawful. The save boundary now judges the nested arms.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const GROUP = '120363001@g.us'
const HOLDER = '628111000001.0'
const ACCOUNT = '628111000001'

const withDefinitive = (value, field, fieldValue) => {
	const answer = Array.isArray(value) ? [...value] : new Uint8Array(value)
	answer[field] = fieldValue
	return answer
}

const lawfulState = async () => {
	const store = new InMemorySignalStore()
	const provider = new EngineSignalProvider(store)
	await provider.createGroupSession(GROUP)
	const state = await store.loadSenderKeyState(`own:${GROUP}`)
	assert.ok(state)
	const { distributionMessage, ...rest } = state
	return {
		...rest,
		iteration: 5,
		skippedMessageKeys: [{ iteration: 2, messageKey: new Uint8Array(32).fill(11) }],
		skippedEvictedRanges: [{ from: 0, through: 1 }]
	}
}

const lawfulSnapshot = () => ({
	keyId: 1,
	holders: [HOLDER],
	previousHolders: [HOLDER],
	holderAccounts: [ACCOUNT]
})

const stateTreatments = [
	['chainKey bytes', (state, field, value) => ({ ...state, chainKey: withDefinitive(state.chainKey, field, value) })],
	['signingPublicKey bytes', (state, field, value) => ({ ...state, signingPublicKey: withDefinitive(state.signingPublicKey, field, value) })],
	['signingPrivateKey bytes', (state, field, value) => ({ ...state, signingPrivateKey: withDefinitive(state.signingPrivateKey, field, value) })],
	['skippedMessageKeys array', (state, field, value) => ({ ...state, skippedMessageKeys: withDefinitive(state.skippedMessageKeys, field, value) })],
	[
		'skipped messageKey bytes',
		(state, field, value) => ({
			...state,
			skippedMessageKeys: [{ iteration: 2, messageKey: withDefinitive(state.skippedMessageKeys[0].messageKey, field, value) }]
		})
	],
	['skippedEvictedRanges array', (state, field, value) => ({ ...state, skippedEvictedRanges: withDefinitive(state.skippedEvictedRanges, field, value) })]
]

for (const [label, mutate] of stateTreatments) {
	test(`fix2273: saveSenderKeyState with definitive ${label} refuses invalid-record`, async () => {
		const store = new InMemorySignalStore()
		const state = await lawfulState()
		await assert.rejects(store.saveSenderKeyState(`own:${GROUP}`, mutate(state, 'error', 'store unavailable')), (err) => err.code === 'signal/invalid-record')
		assert.equal(await store.loadSenderKeyState(`own:${GROUP}`), undefined)
	})
}

test('fix2273: saveSenderKeyState nested arms refuse errors and acknowledged false too', async () => {
	const store = new InMemorySignalStore()
	const state = await lawfulState()
	await assert.rejects(
		store.saveSenderKeyState(`own:${GROUP}`, { ...state, chainKey: withDefinitive(state.chainKey, 'errors', [{ message: 'failed' }]) }),
		(err) => err.code === 'signal/invalid-record'
	)
	await assert.rejects(
		store.saveSenderKeyState(`own:${GROUP}`, { ...state, skippedMessageKeys: withDefinitive(state.skippedMessageKeys, 'acknowledged', false) }),
		(err) => err.code === 'signal/invalid-record'
	)
})

const holderTreatments = [
	['holders array', (snapshot, field, value) => ({ ...snapshot, holders: withDefinitive(snapshot.holders, field, value) })],
	['previousHolders array', (snapshot, field, value) => ({ ...snapshot, previousHolders: withDefinitive(snapshot.previousHolders, field, value) })],
	['holderAccounts array', (snapshot, field, value) => ({ ...snapshot, holderAccounts: withDefinitive(snapshot.holderAccounts, field, value) })]
]

for (const [label, mutate] of holderTreatments) {
	test(`fix2273: saveGroupSenderKeyHolders with definitive ${label} refuses invalid-record`, async () => {
		const store = new InMemorySignalStore()
		await assert.rejects(
			store.saveGroupSenderKeyHolders(GROUP, mutate(lawfulSnapshot(), 'acknowledged', false)),
			(err) => err.code === 'signal/invalid-record'
		)
		assert.equal(await store.loadGroupSenderKeyHolders(GROUP), undefined)
	})
}

test('fix2273 control: plain state and snapshot saves still land and read back', async () => {
	const store = new InMemorySignalStore()
	const state = await lawfulState()
	await store.saveSenderKeyState(`own:${GROUP}`, state)
	const loaded = await store.loadSenderKeyState(`own:${GROUP}`)
	assert.equal(loaded.iteration, 5)
	assert.deepEqual(loaded.skippedEvictedRanges, [{ from: 0, through: 1 }])
	await store.saveGroupSenderKeyHolders(GROUP, lawfulSnapshot())
	assert.deepEqual((await store.loadGroupSenderKeyHolders(GROUP)).holders, [HOLDER])
})

test('fix2273 contrast: error-only nested arms keep invalid-record', async () => {
	const store = new InMemorySignalStore()
	const state = await lawfulState()
	await assert.rejects(
		store.saveSenderKeyState(`own:${GROUP}`, { ...state, chainKey: { error: 'store unavailable' } }),
		(err) => err.code === 'signal/invalid-record'
	)
	await assert.rejects(
		store.saveGroupSenderKeyHolders(GROUP, { ...lawfulSnapshot(), holders: { error: 'store unavailable' } }),
		(err) => err.code === 'signal/invalid-record'
	)
})
