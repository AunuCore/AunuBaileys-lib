// fix2492 (HB-950 addendum 11): a lawful quiz values
// array and a descriptor / pollCreation / options layer
// carrying a definitive refusal field still registered
// and graded. Every layer now refuses
// runtime/quiz-invalid-input, the error-only verdict;
// empty refusal fields stay lawful. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { QuizPollTracker, buildQuizPoll } from '../dist/esm/services/quiz-poll.js'

const hasCode = (code) => (err) => err && err.code === code
const withFields = (value, refusal) => Object.assign(value, refusal)
const tracker = () => new QuizPollTracker({ getResults: () => undefined, getPoll: () => undefined })
const descriptor = () => buildQuizPoll({ name: 'Quiz?', values: ['a', 'b'], correctAnswer: 'a' })

test('fix2492 control: clean and empty-refusal layers build and register', () => {
	for (const refusal of [{}, { error: '', errors: [], acknowledged: true }, { error: 0 }]) {
		const built = buildQuizPoll({ name: 'Quiz?', values: withFields(['a', 'b'], refusal), correctAnswer: 'a' })
		assert.deepEqual(built.values, ['a', 'b'])
		const marked = descriptor()
		marked.values = withFields([...marked.values], refusal)
		marked.pollCreation = { ...marked.pollCreation, options: withFields([...marked.pollCreation.options], refusal) }
		const subject = tracker()
		subject.register('POLL1', withFields(marked, refusal))
		assert.equal(subject.descriptorFor('POLL1').correctAnswerIndex, 0)
	}
})

test('fix2492: a definitive values array refuses quiz-invalid-input at build', () => {
	for (const refusal of [{ error: 'values read failed' }, { acknowledged: false }, { errors: [{ message: 'values read failed' }] }]) {
		assert.throws(
			() => buildQuizPoll({ name: 'Quiz?', values: withFields(['a', 'b'], refusal), correctAnswer: 'a' }),
			hasCode('runtime/quiz-invalid-input')
		)
	}
})

test('fix2492: a definitive descriptor layer refuses quiz-invalid-input at register', () => {
	for (const refusal of [{ error: 'descriptor read failed' }, { acknowledged: false }, { errors: [{ message: 'descriptor read failed' }] }]) {
		const layers = [
			() => withFields(descriptor(), refusal),
			() => {
				const marked = descriptor()
				marked.values = withFields([...marked.values], refusal)
				return marked
			},
			() => {
				const marked = descriptor()
				marked.pollCreation = withFields({ ...marked.pollCreation }, refusal)
				return marked
			},
			() => {
				const marked = descriptor()
				marked.pollCreation = { ...marked.pollCreation, options: withFields([...marked.pollCreation.options], refusal) }
				return marked
			}
		]
		for (const make of layers) {
			const subject = tracker()
			assert.throws(() => subject.register('POLL1', make()), hasCode('runtime/quiz-invalid-input'))
			assert.equal(subject.descriptorFor('POLL1'), undefined)
		}
	}
})

test('fix2492 contrast: an error-only descriptor keeps the quiz-invalid-input verdict', () => {
	assert.throws(() => tracker().register('POLL1', { error: 'descriptor read failed' }), hasCode('runtime/quiz-invalid-input'))
})
