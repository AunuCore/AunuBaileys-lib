// fix2387 (HB-625 addendum 42): a lawful sender-key state
// whose nested signingPublicKey, distributionMessage or
// skipped messageKey bytes, or skippedEvictedRanges array or
// entry, carried a definitive field must refuse
// signal/invalid-record at the memory store save boundary
// instead of storing and reading back as lawful. The byte
// arms were already judged by the shared byte guard; the
// ranges entry was not judged by name (and saved cleanly
// when its field was non-enumerable). Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const signing = await new EngineSignalProvider().identityKeyPair()
const KEY = 'own:group1'

const lawfulState = () => ({
	keyId: 1,
	iteration: 5,
	chainKey: new Uint8Array(32).fill(11),
	signingPublicKey: signing.publicKey,
	signingPrivateKey: signing.privateKey,
	skippedMessageKeys: [{ iteration: 2, messageKey: new Uint8Array(32).fill(12) }],
	skippedEvictedThrough: 1,
	skippedEvictedRanges: [{ from: 0, through: 1 }]
})

const distributionMessage = () =>
	new TextEncoder().encode(
		JSON.stringify({
			v: 1,
			keyId: 1,
			iteration: 0,
			chainKey: Buffer.from(new Uint8Array(32).fill(11)).toString('base64'),
			signingPublicKey: Buffer.from(signing.publicKey).toString('base64')
		})
	)

const withField = (bytes, field, value) => {
	const copy = new Uint8Array(bytes)
	copy[field] = value
	return copy
}

const isDefinitiveRefusal = (err) => err.code === 'signal/invalid-record' && /definitive refusal/.test(err.message)

const refuses = async (state) => {
	const store = new InMemorySignalStore()
	await assert.rejects(store.saveSenderKeyState(KEY, state), isDefinitiveRefusal)
	assert.equal(await store.loadSenderKeyState(KEY), undefined)
}

test('fix2387: definitive signingPublicKey bytes refuse the save', async () => {
	const state = lawfulState()
	state.signingPublicKey = withField(state.signingPublicKey, 'error', 'store unavailable')
	await refuses(state)
})

test('fix2387: definitive distributionMessage bytes refuse the save', async () => {
	const state = { ...lawfulState(), iteration: 0, skippedMessageKeys: [], skippedEvictedThrough: undefined, skippedEvictedRanges: undefined }
	state.distributionMessage = withField(distributionMessage(), 'acknowledged', false)
	await refuses(state)
})

test('fix2387: definitive skipped messageKey bytes refuse the save', async () => {
	const state = lawfulState()
	state.skippedMessageKeys = [
		{ iteration: 2, messageKey: withField(state.skippedMessageKeys[0].messageKey, 'errors', [{ message: 'failed' }]) }
	]
	await refuses(state)
})

test('fix2387: a definitive skippedEvictedRanges array or entry refuses the save', async () => {
	const arrayState = lawfulState()
	arrayState.skippedEvictedRanges.error = 'store unavailable'
	await refuses(arrayState)
	const entryState = lawfulState()
	entryState.skippedEvictedRanges = [{ from: 0, through: 1, error: 'store unavailable' }]
	await refuses(entryState)
	const hiddenState = lawfulState()
	const entry = { from: 0, through: 1 }
	Object.defineProperty(entry, 'error', { value: 'store unavailable', enumerable: false })
	hiddenState.skippedEvictedRanges = [entry]
	await refuses(hiddenState)
})

test('fix2387 control: a plain lawful state still saves and reads back', async () => {
	const store = new InMemorySignalStore()
	await store.saveSenderKeyState(KEY, lawfulState())
	const loaded = await store.loadSenderKeyState(KEY)
	assert.equal(loaded.iteration, 5)
	assert.deepEqual(loaded.skippedEvictedRanges, [{ from: 0, through: 1 }])
})

test('fix2387 control: empty definitive fields on the nested arms stay lawful', async () => {
	const store = new InMemorySignalStore()
	const state = lawfulState()
	state.signingPublicKey = withField(state.signingPublicKey, 'error', '')
	state.skippedEvictedRanges.errors = []
	await store.saveSenderKeyState(KEY, state)
	assert.ok(await store.loadSenderKeyState(KEY))
})

test('fix2387 contrast: an error-only state keeps invalid-record', async () => {
	const store = new InMemorySignalStore()
	await assert.rejects(store.saveSenderKeyState(KEY, { error: 'store unavailable' }), (err) => err.code === 'signal/invalid-record')
})
