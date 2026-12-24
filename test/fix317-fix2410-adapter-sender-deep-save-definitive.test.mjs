// fix2410 (HB-625 addendum 44): a lawful sender-key state
// whose signing bytes, skipped messageKey bytes or
// skippedEvictedRanges array carried a definitive field
// must refuse auth-state/invalid-record at the adapter
// save boundary instead of persisting. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'
import { makeAuthStateFromStore, MemoryAuthKeyValueStore } from '../dist/esm/store/auth-state.js'

const GROUP = '120363001@g.us'

const adapterStore = () => makeAuthStateFromStore(new MemoryAuthKeyValueStore()).signalStore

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

const withField = (value, field, fieldValue) => {
	const copy = Array.isArray(value) ? [...value] : new Uint8Array(value)
	copy[field] = fieldValue
	return copy
}

const treatments = [
	['signingPublicKey bytes', (state) => ({ ...state, signingPublicKey: withField(state.signingPublicKey, 'error', 'store unavailable') })],
	['signingPrivateKey bytes', (state) => ({ ...state, signingPrivateKey: withField(state.signingPrivateKey, 'errors', [{ message: 'failed' }]) })],
	[
		'skipped messageKey bytes',
		(state) => ({
			...state,
			skippedMessageKeys: [{ iteration: 2, messageKey: withField(state.skippedMessageKeys[0].messageKey, 'acknowledged', false) }]
		})
	],
	['skippedEvictedRanges array', (state) => ({ ...state, skippedEvictedRanges: withField(state.skippedEvictedRanges, 'error', 'store unavailable') })]
]

for (const [label, mutate] of treatments) {
	test(`fix2410: adapter saveSenderKeyState with definitive ${label} refuses invalid-record`, async () => {
		const store = adapterStore()
		const state = await lawfulState()
		await assert.rejects(store.saveSenderKeyState(`own:${GROUP}`, mutate(state)), (err) => err.code === 'auth-state/invalid-record')
		assert.equal(await store.loadSenderKeyState(`own:${GROUP}`), undefined)
	})
}

test('fix2410 control: a plain lawful state still saves and reads back', async () => {
	const store = adapterStore()
	const state = await lawfulState()
	await store.saveSenderKeyState(`own:${GROUP}`, state)
	const loaded = await store.loadSenderKeyState(`own:${GROUP}`)
	assert.equal(loaded.iteration, 5)
	assert.deepEqual(loaded.skippedEvictedRanges, [{ from: 0, through: 1 }])
})

test('fix2410 control: empty definitive spellings on the deep arms stay lawful', async () => {
	const store = adapterStore()
	const state = await lawfulState()
	state.signingPublicKey = withField(state.signingPublicKey, 'error', '')
	state.skippedEvictedRanges = withField(state.skippedEvictedRanges, 'errors', [])
	await store.saveSenderKeyState(`own:${GROUP}`, state)
	assert.ok(await store.loadSenderKeyState(`own:${GROUP}`))
})

test('fix2410 contrast: an error-only state keeps invalid-record', async () => {
	const store = adapterStore()
	await assert.rejects(store.saveSenderKeyState(`own:${GROUP}`, { error: 'store unavailable' }), (err) => err.code === 'auth-state/invalid-record')
})
