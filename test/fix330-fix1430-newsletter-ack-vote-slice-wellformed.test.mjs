// fix1430 (HB-1018 addendum 124): two raw slices on the
// send/ack path cut surrogate pairs in half — the
// newsletter-status ack application_error text at 256 and
// the vote-poll unknown-key echo at 512 — and the
// KernelError sanitizer echoed the manufactured U+FFFD.
// Both caps now use the kernel well-formed renderer.

import assert from 'node:assert/strict'
import test from 'node:test'

import { parseNewsletterStatusAck } from '../dist/esm/services/newsletter-status.js'
import { NewsletterVotePoll } from '../dist/esm/services/newsletter-vote-poll.js'

const ASTRAL = '\u{1F600}'
const CHANNEL = '120363999999999999@newsletter'

const capture = (fn) => {
	try {
		fn()
	} catch (err) {
		return err
	}
	throw new Error('expected a throw')
}
const captureAsync = async (fn) => {
	try {
		await fn()
	} catch (err) {
		return err
	}
	throw new Error('expected a throw')
}

test('fix1430: an astral character straddling the 256 ack-text cap drops whole', () => {
	const ack = {
		tag: 'ack',
		attrs: { id: 'ACK1' },
		content: [{ tag: 'application_error', attrs: { code: '500', text: `${'a'.repeat(255)}${ASTRAL}${'b'.repeat(16)}` } }]
	}
	const err = capture(() => parseNewsletterStatusAck(ack))
	assert.equal(err.code, 'newsletter-status/ack-error')
	assert.equal(err.context?.applicationText, 'a'.repeat(255), 'the dangling high surrogate is dropped, not replaced')
	assert.ok(!err.message.includes('�'), 'no manufactured replacement artifact')
})

test('fix1430: an astral character straddling the 512 vote-key cap drops whole', async () => {
	const poll = new NewsletterVotePoll(async () => ({ tag: 'iq', attrs: { type: 'result' }, content: [] }))
	const straddleKey = `${'k'.repeat(511)}${ASTRAL}tail`
	const err = await captureAsync(() => poll.vote(CHANNEL, { serverId: '42', options: [0], [straddleKey]: 1 }))
	assert.ok(!err.message.includes('�'), 'no manufactured replacement artifact')
	assert.ok(err.message.includes('k'.repeat(511)), 'the capped key rides whole up to the boundary')
	assert.ok(!err.message.includes(ASTRAL), 'the straddling pair is dropped, not halved')
})

test('fix1430 control: pairs fully inside the caps survive', async () => {
	const ack = {
		tag: 'ack',
		attrs: { id: 'ACK2' },
		content: [{ tag: 'application_error', attrs: { code: '500', text: `${'a'.repeat(254)}${ASTRAL}${'b'.repeat(16)}` } }]
	}
	const err = capture(() => parseNewsletterStatusAck(ack))
	assert.equal(err.context?.applicationText, `${'a'.repeat(254)}${ASTRAL}`)

	const poll = new NewsletterVotePoll(async () => ({ tag: 'iq', attrs: { type: 'result' }, content: [] }))
	const insideKey = `${'k'.repeat(510)}${ASTRAL}tail`
	const voteErr = await captureAsync(() => poll.vote(CHANNEL, { serverId: '42', options: [0], [insideKey]: 1 }))
	assert.ok(voteErr.message.includes(ASTRAL), 'the whole pair survives inside the cap')
})
