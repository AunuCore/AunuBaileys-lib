// fix2383 (HB-695 addendum 25): a lawful sender-key state
// whose nested signingPublicKey or distributionMessage bytes,
// skipped entry, or skipped messageKey bytes carried a
// definitive field was accepted by the save-boundary
// consistency guard. Fully offline.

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

const withField = (value, field, fieldValue) => {
	const copy = value instanceof Uint8Array ? new Uint8Array(value) : { ...value }
	copy[field] = fieldValue
	return copy
}

const fail = (reason) => {
	throw new Error(reason)
}

test('fix2383: definitive signingPublicKey bytes fail, with or without the private half', () => {
	const peerState = lawfulState()
	delete peerState.signingPrivateKey
	peerState.signingPublicKey = withField(peerState.signingPublicKey, 'error', 'store unavailable')
	assert.throws(() => assertSenderKeyStateConsistent(peerState, fail), /definitive refusal/)
	const ownState = lawfulState()
	ownState.signingPublicKey = withField(ownState.signingPublicKey, 'acknowledged', false)
	assert.throws(() => assertSenderKeyStateConsistent(ownState, fail), /definitive refusal/)
})

test('fix2383: definitive distributionMessage bytes fail', () => {
	const state = { ...lawfulState(), iteration: 0, skippedMessageKeys: [] }
	state.distributionMessage = withField(distributionMessage(), 'errors', [{ message: 'store unavailable' }])
	assert.throws(() => assertSenderKeyStateConsistent(state, fail), /definitive refusal/)
})

test('fix2383: a definitive skipped entry or its messageKey bytes fail', () => {
	const entryState = lawfulState()
	entryState.skippedMessageKeys = [withField(entryState.skippedMessageKeys[0], 'error', 'store unavailable')]
	assert.throws(() => assertSenderKeyStateConsistent(entryState, fail), /definitive refusal/)
	const keyState = lawfulState()
	keyState.skippedMessageKeys = [
		{ iteration: 2, messageKey: withField(keyState.skippedMessageKeys[0].messageKey, 'acknowledged', false) }
	]
	assert.throws(() => assertSenderKeyStateConsistent(keyState, fail), /definitive refusal/)
})

test('fix2383 control: a plain lawful state still passes', () => {
	assertSenderKeyStateConsistent(lawfulState(), fail)
	assertSenderKeyStateConsistent(
		{ ...lawfulState(), iteration: 0, skippedMessageKeys: [], distributionMessage: distributionMessage() },
		fail
	)
})

test('fix2383 control: empty definitive fields on the nested arms stay lawful', () => {
	const state = lawfulState()
	state.signingPublicKey = withField(state.signingPublicKey, 'error', '')
	state.skippedMessageKeys = [{ ...state.skippedMessageKeys[0], errors: [] }]
	assertSenderKeyStateConsistent(state, fail)
})

test('fix2383 contrast: an error-only state keeps the fail verdict, not a raw TypeError', () => {
	assert.throws(
		() => assertSenderKeyStateConsistent({ error: 'store unavailable' }, fail),
		(err) => !(err instanceof TypeError) && /definitive refusal/.test(err.message)
	)
})
