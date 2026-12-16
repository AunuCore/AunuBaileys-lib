// fix325-h-quiz-copy-cap.test.mjs — batch 3.0.25
// item 136 (HB-982 addendum 133): a lying values
// iterator defeated the quiz option cap — the walk
// capped what it saw, but nothing accounted for the
// pinned length, so a list promising five options
// and yielding two built (and registered) a
// descriptor whose tail was never judged. The
// pinned length is now judged and the walk must
// account for it. Trials fail without the fix;
// controls pin honest lists and the walk cap.

import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { QuizPollTracker, buildQuizPoll } from '../dist/esm/services/quiz-poll.js'

const quizInvalid = (err) => err instanceof KernelError && err.code === 'runtime/quiz-invalid-input'

const mkTracker = () =>
	new QuizPollTracker({
		getResults: () => ({ counts: [], total: 0 }),
		getPoll: () => undefined
	})

const lyingValues = (claimedLength, yielded) => {
	const backing = ['Opt0', 'Opt1']
	return new Proxy(backing, {
		get(target, prop, receiver) {
			if (prop === 'length') {
				return claimedLength
			}

			if (prop === Symbol.iterator) {
				return function* () {
					for (let i = 0; i < yielded; i++) {
						yield `Opt${i}`
					}
				}
			}

			return Reflect.get(target, prop, receiver)
		}
	})
}

test('item 136: buildQuizPoll refuses a values iterator yielding fewer than its length', () => {
	assert.throws(() => buildQuizPoll({ name: 'Quiz', values: lyingValues(5, 2) }), quizInvalid)
})

test('item 136: register refuses a descriptor whose values iterator underruns its length', () => {
	const tracker = mkTracker()
	const descriptor = {
		name: 'Quiz',
		values: lyingValues(5, 2),
		pollCreation: { name: 'Quiz', options: ['Opt0', 'Opt1'] },
		hideVoters: false,
		canAddOption: false
	}
	assert.throws(() => tracker.register('poll-1', descriptor), quizInvalid)
})

test('item 136 control: the walk cap still refuses 200 yielded options', () => {
	assert.throws(() => buildQuizPoll({ name: 'Quiz', values: lyingValues(2, 200) }), quizInvalid)
})

test('item 136 control: an honest values list still builds and registers', () => {
	const descriptor = buildQuizPoll({ name: 'Quiz', values: ['Opt0', 'Opt1'], correctAnswer: 'Opt0' })
	assert.deepEqual(descriptor.values, ['Opt0', 'Opt1'])
	const tracker = mkTracker()
	tracker.register('poll-1', descriptor)
	assert.equal(tracker.descriptorFor('poll-1')?.name, 'Quiz')
})
