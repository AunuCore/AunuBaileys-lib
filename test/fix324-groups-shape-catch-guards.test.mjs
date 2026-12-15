// fix324-groups-shape-catch-guards.test.mjs — batch 3.0.24
// items 25/26 (HB-1004 addenda 255/256): Array.isArray /
// instanceof shape probes and catch-block instanceof ran
// unguarded in the vote-poll and the newsletter picture
// gate — a revoked proxy escaped as a raw TypeError
// instead of the site's structured verdict. Trials fail
// without the fix; controls pin healthy inputs.

import assert from 'node:assert/strict'
import test from 'node:test'

import { NewsletterService } from '../dist/esm/services/newsletter.js'
import { NewsletterVotePoll } from '../dist/esm/services/newsletter-vote-poll.js'

const CHANNEL = '120363000000000111@newsletter'
const hasCode = (code) => (err) => err && err.code === code

const revoked = (target) => {
	const { proxy, revoke } = Proxy.revocable(target, {})
	revoke()
	return proxy
}

const makePort = () => ({
	onNode: () => () => {},
	sendNode: () => {},
	query: async () => ({
		tag: 'iq',
		attrs: { type: 'result' },
		content: [{ tag: 'result', attrs: {}, content: Buffer.from(JSON.stringify({ data: { xwa2_newsletter_update: {} } })) }]
	})
})

test('item 25: revoked vote input and options refuse structurally', async () => {
	const poll = new NewsletterVotePoll(async () => ({ acknowledged: true }))
	await assert.rejects(() => poll.vote(CHANNEL, revoked({})), hasCode('runtime/newsletter-vote-invalid-input'))
	await assert.rejects(() => poll.vote(CHANNEL, { serverId: 'S1', options: revoked(['yes']) }), hasCode('runtime/newsletter-vote-invalid-input'))
})

test('item 25: revoked picture bytes refuse structurally', async () => {
	const newsletter = new NewsletterService(makePort())
	await assert.rejects(() => newsletter.updateNewsletterPicture(CHANNEL, revoked(new Uint8Array([1, 2, 3]))), hasCode('service/invalid-request'))
	await assert.rejects(() => newsletter.updateNewsletterPicture(CHANNEL, 42), hasCode('service/invalid-request'))
})

test('item 26: a getter throwing a revoked proxy takes the structured vote verdict', async () => {
	const poll = new NewsletterVotePoll(async () => ({ acknowledged: true }))
	const input = { options: ['yes'] }
	Object.defineProperty(input, 'serverId', {
		enumerable: true,
		get() {
			throw revoked({})
		}
	})
	await assert.rejects(() => poll.vote(CHANNEL, input), hasCode('runtime/newsletter-vote-invalid-input'))

	const optionsInput = { serverId: 'S1' }
	Object.defineProperty(optionsInput, 'options', {
		enumerable: true,
		get() {
			throw revoked({})
		}
	})
	await assert.rejects(() => poll.vote(CHANNEL, optionsInput), hasCode('runtime/newsletter-vote-invalid-input'))
})

test('item 26: an option element getter throwing a revoked proxy refuses structurally', async () => {
	const poll = new NewsletterVotePoll(async () => ({ acknowledged: true }))
	const options = ['yes']
	Object.defineProperty(options, '0', {
		enumerable: true,
		get() {
			throw revoked({})
		}
	})
	await assert.rejects(() => poll.vote(CHANNEL, { serverId: 'S1', options }), hasCode('runtime/newsletter-vote-invalid-input'))
})

test('items 25/26 control: a healthy vote and picture still pass', async () => {
	const poll = new NewsletterVotePoll(async () => ({ acknowledged: true }), { now: () => 1700000000000 })
	const receipt = await poll.vote(CHANNEL, { serverId: 'S1', options: ['yes'] })
	assert.deepEqual(receipt.options, ['yes'])
	const newsletter = new NewsletterService(makePort())
	await newsletter.updateNewsletterPicture(CHANNEL, new Uint8Array([1, 2, 3]))
})
