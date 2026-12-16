// fix326-b7-newsletter-vote — batch 3.0.26 items 87/112
// (HB-729 add. 38, HB-982 add. 151): NewsletterVotePoll
// options/inputs accepted typo keys and array options
// silently, and identifiers/option names had no length
// cap. Trials fail without the fixes; controls pin the
// healthy vote.

import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { NewsletterVotePoll } from '../dist/esm/services/newsletter-vote-poll.js'

const hasCode = (code) => (err) => err instanceof KernelError && err.code === code
const CHANNEL = '120363000000000111@newsletter'

const makeVoter = (options) => {
	const calls = []
	const voter = new NewsletterVotePoll(async (vote) => {
		calls.push(vote)
	}, options)
	return { voter, calls }
}

test('item 87: typo option and input keys refuse', async () => {
	assert.throws(() => new NewsletterVotePoll(async () => {}, { nwo: () => 1 }), hasCode('runtime/newsletter-vote-invalid-options'))
	assert.throws(() => new NewsletterVotePoll(async () => {}, []), hasCode('runtime/newsletter-vote-invalid-options'))
	const { voter } = makeVoter()
	await assert.rejects(() => voter.vote(CHANNEL, { serverID: 'srv-9', options: ['A'] }), hasCode('runtime/newsletter-vote-invalid-input'))
})

test('item 87: control — the recorded keys drive the vote', async () => {
	const { voter, calls } = makeVoter({ now: () => 1700000000000 })
	const receipt = await voter.vote(CHANNEL, { serverId: 'srv-9', options: ['A'] })
	assert.equal(receipt.sentAt, 1700000000000)
	assert.equal(calls.length, 1)
	assert.equal(calls[0].serverId, 'srv-9')
})

test('item 112: overlong serverId and option names refuse before the port', async () => {
	const { voter, calls } = makeVoter()
	await assert.rejects(() => voter.vote(CHANNEL, { serverId: 's'.repeat(5000), options: ['A'] }), hasCode('runtime/newsletter-vote-invalid-input'))
	await assert.rejects(() => voter.vote(CHANNEL, { serverId: 'srv-1', options: ['o'.repeat(5000)] }), hasCode('runtime/newsletter-vote-invalid-input'))
	assert.equal(calls.length, 0)
})

test('item 112: control — capped identifiers and options vote normally', async () => {
	const { voter, calls } = makeVoter()
	const receipt = await voter.vote(CHANNEL, { serverId: 'srv-1', options: ['A'] })
	assert.equal(receipt.serverId, 'srv-1')
	assert.deepEqual(receipt.options, ['A'])
	assert.equal(calls.length, 1)
})
