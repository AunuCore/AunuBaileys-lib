// fix332-fix1636-newsletter-vote-now-liveness — HB-1004
// addendum 386 (batch 3.0.32 item 68): the NewsletterVotePoll
// `now` slot was judged by typeof alone — a revoked
// callable answered 'function', construction passed, and
// every vote then failed clock-failed. The slot now
// takes the same isLiveFunction verdict as sendVote.

import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { NewsletterVotePoll } from '../dist/esm/services/newsletter-vote-poll.js'

const revokedCallable = () => {
	const { proxy, revoke } = Proxy.revocable(function () {
		return 1
	}, {})
	revoke()
	return proxy
}
const sendVote = async () => ({ acknowledged: true })
const input = { serverId: '42', options: ['yes'] }

test('control: a live now produces a receipt; a revoked sendVote refuses construction', async () => {
	const poll = new NewsletterVotePoll(sendVote, { now: () => 1700000000000 })
	const receipt = await poll.vote('123@newsletter', input)
	assert.equal(receipt.sentAt, 1700000000000)
	assert.throws(
		() => new NewsletterVotePoll(revokedCallable(), { now: () => 1700000000000 }),
		(err) => err instanceof KernelError && err.code === 'runtime/newsletter-vote-invalid-options'
	)
})

test('a revoked now refuses construction structured instead of failing every vote', () => {
	assert.throws(
		() => new NewsletterVotePoll(sendVote, { now: revokedCallable() }),
		(err) => err instanceof KernelError && err.code === 'runtime/newsletter-vote-invalid-options'
	)
})
