// fix2384 (HB-627 addendum 42): a lawful skippedEvictedRanges
// array or entry carrying a definitive field was accepted by
// the sender-key consistency guard as a replay-vs-evicted
// classification record (it failed only incidentally as a
// watermark-coherence mismatch). Fully offline.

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
	skippedMessageKeys: [{ iteration: 2, messageKey: new Uint8Array(32).fill(12) }],
	skippedEvictedThrough: 1,
	skippedEvictedRanges: [{ from: 0, through: 1 }]
})

const fail = (reason) => {
	throw new Error(reason)
}

test('fix2384: a definitive skippedEvictedRanges array fails by name', () => {
	const state = lawfulState()
	state.skippedEvictedRanges = [{ from: 0, through: 1 }]
	state.skippedEvictedRanges.error = 'store unavailable'
	assert.throws(() => assertSenderKeyStateConsistent(state, fail), /definitive refusal/)
	const ackState = lawfulState()
	ackState.skippedEvictedRanges.acknowledged = false
	assert.throws(() => assertSenderKeyStateConsistent(ackState, fail), /definitive refusal/)
})

test('fix2384: a definitive skippedEvictedRanges entry fails by name', () => {
	const state = lawfulState()
	state.skippedEvictedRanges = [{ from: 0, through: 1, errors: [{ message: 'store unavailable' }] }]
	assert.throws(() => assertSenderKeyStateConsistent(state, fail), /definitive refusal/)
})

test('fix2384 control: plain lawful ranges still pass', () => {
	assertSenderKeyStateConsistent(lawfulState(), fail)
})

test('fix2384 control: empty definitive fields on the ranges stay lawful', () => {
	const state = lawfulState()
	state.skippedEvictedRanges.error = ''
	state.skippedEvictedRanges[0].errors = []
	state.skippedEvictedRanges[0].acknowledged = true
	assertSenderKeyStateConsistent(state, fail)
})

test('fix2384 contrast: error-only ranges keep the fail verdict, not a raw TypeError', () => {
	const state = lawfulState()
	state.skippedEvictedRanges = { error: 'store unavailable' }
	assert.throws(
		() => assertSenderKeyStateConsistent(state, fail),
		(err) => !(err instanceof TypeError) && /definitive refusal/.test(err.message)
	)
})
