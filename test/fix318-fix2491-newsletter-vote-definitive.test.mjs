// fix2491 (HB-975 addendum 126): lawful newsletter
// vote port/clock functions and a selected-options
// array carrying a definitive refusal field still sent
// the vote and issued its receipt. They now take the
// invalid-options / invalid-input verdicts of their
// surfaces; empty refusal fields stay lawful. Offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { NewsletterVotePoll } from '../dist/esm/services/newsletter-vote-poll.js'

const hasCode = (code) => (err) => err && err.code === code
const withFields = (value, refusal) => Object.assign(value, refusal)
const JID = '120363000000000000@newsletter'

test('fix2491 control: clean and empty-refusal ports/clocks/options cast the vote', async () => {
	for (const refusal of [{}, { error: '', errors: [], acknowledged: true }, { error: 0 }]) {
		const sent = []
		const poll = new NewsletterVotePoll(
			withFields(async (vote) => {
				sent.push(vote)
			}, refusal),
			{ now: withFields(() => 1700000000000, refusal) }
		)
		const receipt = await poll.vote(JID, { id: 'POLL1', options: withFields(['yes'], refusal) })
		assert.deepEqual(receipt.options, ['yes'])
		assert.equal(sent.length, 1)
	}
})

test('fix2491: a definitive sendVote or now refuses invalid-options', () => {
	for (const refusal of [{ error: 'port read failed' }, { acknowledged: false }, { errors: [{ message: 'port read failed' }] }]) {
		assert.throws(() => new NewsletterVotePoll(withFields(async () => {}, refusal)), hasCode('runtime/newsletter-vote-invalid-options'))
		assert.throws(
			() => new NewsletterVotePoll(async () => {}, { now: withFields(() => 1700000000000, refusal) }),
			hasCode('runtime/newsletter-vote-invalid-options')
		)
	}
})

test('fix2491: a definitive options array refuses invalid-input and sends nothing', async () => {
	for (const refusal of [{ error: 'options read failed' }, { acknowledged: false }, { errors: [{ message: 'options read failed' }] }]) {
		let sent = 0
		const poll = new NewsletterVotePoll(async () => {
			sent += 1
		})
		await assert.rejects(poll.vote(JID, { id: 'POLL1', options: withFields(['yes'], refusal) }), hasCode('runtime/newsletter-vote-invalid-input'))
		assert.equal(sent, 0)
	}
})

test('fix2491 contrast: error-only options keep the invalid-input verdict', async () => {
	const poll = new NewsletterVotePoll(async () => {})
	await assert.rejects(
		poll.vote(JID, { id: 'POLL1', options: { error: 'options read failed' } }),
		hasCode('runtime/newsletter-vote-invalid-input')
	)
})
