// fix2330 (HB-695 addendum 24): a lawful sender-key state
// record, its chainKey or signingPrivateKey bytes, or its
// skippedMessageKeys array carrying a definitive field was
// accepted as consistent at the save boundary. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider } from '../dist/esm/signal/index.js'
import { assertSenderKeyStateConsistent } from '../dist/esm/signal/signal-store.js'

const signing = await new EngineSignalProvider().identityKeyPair()

const lawfulState = () => ({
	keyId: 1,
	iteration: 5,
	chainKey: new Uint8Array(32).fill(11),
	signingPublicKey: signing.publicKey,
	signingPrivateKey: signing.privateKey,
	skippedMessageKeys: [{ iteration: 2, messageKey: new Uint8Array(32).fill(12) }]
})

const withField = (value, field, fieldValue) => {
	const copy = Array.isArray(value) ? [...value] : new Uint8Array(value)
	copy[field] = fieldValue
	return copy
}

const fail = (reason) => {
	throw new Error(reason)
}

test('fix2330: a definitive state record fails', () => {
	assert.throws(() => assertSenderKeyStateConsistent({ ...lawfulState(), error: 'store unavailable' }, fail), /definitive refusal/)
	assert.throws(() => assertSenderKeyStateConsistent({ ...lawfulState(), acknowledged: false }, fail), /definitive refusal/)
})

test('fix2330: definitive chainKey or signingPrivateKey bytes fail', () => {
	const chain = lawfulState()
	chain.chainKey = withField(chain.chainKey, 'errors', [{ message: 'store unavailable' }])
	assert.throws(() => assertSenderKeyStateConsistent(chain, fail), /definitive refusal/)
	const signingState = lawfulState()
	signingState.signingPrivateKey = withField(signingState.signingPrivateKey, 'error', 'store unavailable')
	assert.throws(() => assertSenderKeyStateConsistent(signingState, fail), /definitive refusal/)
})

test('fix2330: a definitive skippedMessageKeys array fails', () => {
	const state = lawfulState()
	state.skippedMessageKeys = withField(state.skippedMessageKeys, 'acknowledged', false)
	assert.throws(() => assertSenderKeyStateConsistent(state, fail), /definitive refusal/)
})

test('fix2330 control: a plain lawful state still passes', () => {
	assertSenderKeyStateConsistent(lawfulState(), fail)
})

test('fix2330 control: empty definitive fields stay lawful', () => {
	const state = lawfulState()
	state.error = ''
	state.chainKey = withField(state.chainKey, 'errors', [])
	state.skippedMessageKeys = withField(state.skippedMessageKeys, 'acknowledged', true)
	assertSenderKeyStateConsistent(state, fail)
})

test('fix2330 contrast: an error-only state keeps the fail verdict, not a raw TypeError', () => {
	assert.throws(
		() => assertSenderKeyStateConsistent({ error: 'store unavailable' }, fail),
		(err) => !(err instanceof TypeError) && /definitive refusal/.test(err.message)
	)
})
