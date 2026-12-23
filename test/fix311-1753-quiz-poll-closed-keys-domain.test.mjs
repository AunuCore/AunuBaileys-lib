// fix311-1753 — HB-729 addendum 55: typo'd quiz keys were
// dropped silently (voters exposed, no correct answer), and
// the descriptor accepted duplicate options and over-cap names
// the encoder refuses. Unknown keys refuse; the descriptor
// shares the encoder domain. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { buildQuizPoll } from '../dist/esm/services/quiz-poll.js'

const invalid = (err) => err instanceof KernelError && err.code === 'runtime/quiz-invalid-input'

test('fix1753: typo keys refuse instead of downgrading the descriptor', () => {
	assert.throws(() => buildQuizPoll({ name: 'Q', values: ['a', 'b'], hideVoterr: true }), invalid)
	assert.throws(() => buildQuizPoll({ name: 'Q', values: ['a', 'b'], correctAnswerr: 'a' }), invalid)
})

test('fix1753: duplicate options and over-cap strings refuse at the builder', () => {
	assert.throws(() => buildQuizPoll({ name: 'Q', values: ['a', 'a'] }), invalid)
	assert.throws(() => buildQuizPoll({ name: 'n'.repeat(300000), values: ['a', 'b'] }), invalid)
	assert.throws(() => buildQuizPoll({ name: 'Q', values: ['a', 'o'.repeat(300000)] }), invalid)
})

test('fix1753 control: a sound quiz descriptor still builds', () => {
	const descriptor = buildQuizPoll({ name: 'Q', values: ['a', 'b'], correctAnswer: 'a', hideVoter: true })
	assert.equal(descriptor.hideVoters, true)
	assert.equal(descriptor.correctAnswerIndex, 0)
	assert.equal(descriptor.pollCreation.selectableCount, 1)
})
