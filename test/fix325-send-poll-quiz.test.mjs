// fix325-send-poll-quiz.test.mjs — batch 3.0.25 SEND
// regressions: HB-729 addendum 22 (unknown keys at poll
// and scheduled boundaries), HB-1004 addendum 287 (poll
// ingest snapshot/budget/getter guards), HB-829
// addendum 1 + HB-1004 addendum 288 + HB-1018
// addendum 100 (quiz tracker manager validation, getter
// guards, pollId predicate). Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { PollManager } from '../dist/esm/services/poll.js'
import { QuizPollTracker, buildQuizPoll } from '../dist/esm/services/quiz-poll.js'
import { ScheduledMessageRegistry, encodeScheduledMessage, generateRevealKey } from '../dist/esm/services/scheduled.js'

const VOTER = '628111@s.whatsapp.net'
const CHAT = '628222@s.whatsapp.net'

const makePoll = () => {
	const manager = new PollManager({
		send: async () => ({ id: 'POLL1' })
	})
	return manager
}

test('HB-729 addendum 22: createPoll refuses unknown option keys', async () => {
	const manager = makePoll()
	await assert.rejects(
		manager.createPoll(CHAT, 'q', ['a', 'b'], { selectablecount: 1 }),
		(error) => error.code === 'messages/invalid-poll'
	)
})

test('HB-1004 addendum 287: ingest refuses a throwing selectedHashes getter structurally', async () => {
	const manager = makePoll()
	await manager.createPoll(CHAT, 'q', ['a', 'b'])
	const hostile = {
		pollId: 'POLL1',
		voter: VOTER,
		get selectedHashes() {
			throw new TypeError('hostile')
		}
	}
	assert.throws(() => manager.ingestDecodedVote(hostile), (error) => error.code === 'messages/invalid-vote')
})

test('HB-1004 addendum 287: ingest bounds a duplicate flood by the examined budget', async () => {
	const manager = makePoll()
	const poll = await manager.createPoll(CHAT, 'q', ['a', 'b'])
	const hash = poll.optionHashes[0]
	const flood = Array.from({ length: 5000 }, () => hash)
	assert.throws(
		() => manager.ingestDecodedVote({ pollId: 'POLL1', voter: VOTER, selectedHashes: flood }),
		(error) => error.code === 'messages/invalid-vote'
	)
})

test('HB-1004 addendum 287: ingest caps distinct hashes during the walk', async () => {
	const manager = makePoll()
	await manager.createPoll(CHAT, 'q', ['a', 'b'])
	const many = Array.from({ length: 300 }, (_v, i) => i.toString(16).padStart(64, '0'))
	assert.throws(
		() => manager.ingestDecodedVote({ pollId: 'POLL1', voter: VOTER, selectedHashes: many }),
		(error) => error.code === 'messages/invalid-vote'
	)
	// Control: a normal vote ingests.
	manager.ingestVoteByOptions({ pollId: 'POLL1', voter: VOTER, selectedOptions: ['a'] })
	assert.equal(manager.getResults('POLL1').counts.a, 1)
})

test('HB-1004 addendum 287: ingest snapshots its fields once', async () => {
	const manager = makePoll()
	const poll = await manager.createPoll(CHAT, 'q', ['a', 'b'])
	let reads = 0
	const flip = {
		pollId: 'POLL1',
		selectedHashes: [poll.optionHashes[0]],
		get voter() {
			reads += 1
			if (reads > 1) throw new TypeError('second read')
			return VOTER
		}
	}
	assert.doesNotThrow(() => manager.ingestDecodedVote(flip))
	assert.equal(reads, 1, 'the voter field is read exactly once')
	assert.equal(manager.getResults('POLL1').counts.a, 1, 'the vote files under the snapshotted voter')
})

test('HB-829 addendum 1: the quiz tracker refuses array and slotless managers', () => {
	assert.throws(() => new QuizPollTracker([]), (error) => error.code === 'runtime/quiz-invalid-input')
	assert.throws(() => new QuizPollTracker({}), (error) => error.code === 'runtime/quiz-invalid-input')
	assert.throws(
		() => new QuizPollTracker({ getResults: () => undefined }),
		(error) => error.code === 'runtime/quiz-invalid-input'
	)
	const manager = makePoll()
	assert.doesNotThrow(() => new QuizPollTracker(manager))
})

test('HB-1004 addendum 288: quiz boundaries refuse throwing getters structurally', () => {
	const hostileInput = {
		get name() {
			throw new TypeError('hostile')
		},
		values: ['a', 'b']
	}
	assert.throws(() => buildQuizPoll(hostileInput), (error) => error.code === 'runtime/quiz-invalid-input')

	const tracker = new QuizPollTracker(makePoll())
	const hostileDescriptor = {
		name: 'q',
		get values() {
			throw new TypeError('hostile')
		},
		pollCreation: { name: 'q', options: ['a', 'b'] },
		hideVoters: false,
		canAddOption: false
	}
	assert.throws(() => tracker.register('POLL1', hostileDescriptor), (error) => error.code === 'runtime/quiz-invalid-input')

	const revoked = Proxy.revocable(['a', 'b'], {})
	revoked.revoke()
	assert.throws(
		() => buildQuizPoll({ name: 'q', values: revoked.proxy }),
		(error) => error.code === 'runtime/quiz-invalid-input'
	)
})

test('HB-1018 addendum 100: quiz register refuses whitespace and overlong poll ids', () => {
	const tracker = new QuizPollTracker(makePoll())
	const descriptor = buildQuizPoll({ name: 'q', values: ['a', 'b'], correctAnswer: 'a' })
	assert.throws(() => tracker.register('has space', descriptor), (error) => error.code === 'runtime/quiz-invalid-input')
	assert.throws(() => tracker.register('x'.repeat(2000), descriptor), (error) => error.code === 'runtime/quiz-invalid-input')
	assert.throws(() => tracker.register('bad\u200bid', descriptor), (error) => error.code === 'runtime/quiz-invalid-input')
	assert.doesNotThrow(() => tracker.register('POLL1', descriptor))
})

test('HB-729 addendum 22: scheduled surfaces refuse unknown input keys', () => {
	const key = generateRevealKey()
	const input = { chatId: CHAT, content: { text: 'x' }, sendAtSeconds: 1700003600, nowSeconds: 1700000000 }
	assert.doesNotThrow(() => encodeScheduledMessage(input, key))
	assert.throws(
		() => encodeScheduledMessage({ ...input, sendAtSecond: 1700003600 }, key),
		(error) => error.code === 'scheduled/invalid-input'
	)
	const registry = new ScheduledMessageRegistry()
	assert.throws(
		() => registry.add({ ...input, chatid: CHAT }, key),
		(error) => error.code === 'scheduled/invalid-input'
	)
})
