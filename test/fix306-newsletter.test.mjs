// FIX 3.0.6 regression tests — NEWSLETTER cluster (HB-729 addendum 5).
//
// HB-729 add. 5: newsletterBatchAction validated the channel JIDs
// strictly but never validated `action`. The per-channel dispatch is
// a switch without a default, so an unrecorded action from a plain-JS
// caller ('explode', undefined, a case typo like 'Follow') fell
// through, sent no query at all, and still resolved { ok: true } for
// every channel — fabricated success. The fix refuses an unsupported
// action at the boundary with 'service/invalid-request', mirroring
// the JID validation in the same method, and the dispatch switch
// throws on default as a second line of defence.

import assert from 'node:assert/strict'
import test from 'node:test'

import { NewsletterService } from '../dist/esm/services/newsletter.js'

const BATCH_DATA_PATHS = [
	'xwa2_newsletter_join_v2',
	'xwa2_newsletter_leave_v2',
	'xwa2_newsletter_mute_v2',
	'xwa2_newsletter_unmute_v2',
	'xwa2_newsletter_delete_v2'
]

// Fake SessionPort: counts Mex queries and answers each one with a
// result envelope whose data carries every batch data path, so any
// recorded action parses successfully.
const makeFakePort = () => {
	let queries = 0
	const port = {
		query: async () => {
			queries += 1
			const data = {}
			for (const path of BATCH_DATA_PATHS) {
				data[path] = {}
			}

			return {
				tag: 'iq',
				attrs: { type: 'result' },
				content: [{ tag: 'result', attrs: {}, content: Buffer.from(JSON.stringify({ data })) }]
			}
		},
		sendNode: () => {},
		onNode: () => () => {},
		state: () => 'open',
		creds: () => undefined,
		signal: undefined,
		identity: undefined
	}
	return { port, queries: () => queries }
}

const isInvalidRequest = (err) => err?.code === 'service/invalid-request'

test('HB-729 add. 5: an unrecorded batch action is refused and sends no query', async () => {
	const fake = makeFakePort()
	const newsletter = new NewsletterService(fake.port)
	await assert.rejects(
		() => newsletter.newsletterBatchAction('explode', ['111@newsletter', '222@newsletter'], { delayMs: 0 }),
		(err) => isInvalidRequest(err) && err.message.includes('explode')
	)
	assert.equal(fake.queries(), 0)
})

test('HB-729 add. 5: an undefined batch action is refused and sends no query', async () => {
	const fake = makeFakePort()
	const newsletter = new NewsletterService(fake.port)
	await assert.rejects(() => newsletter.newsletterBatchAction(undefined, ['111@newsletter'], { delayMs: 0 }), isInvalidRequest)
	assert.equal(fake.queries(), 0)
})

test('HB-729 add. 5: a case-typo batch action is refused and sends no query', async () => {
	const fake = makeFakePort()
	const newsletter = new NewsletterService(fake.port)
	await assert.rejects(
		() => newsletter.newsletterBatchAction('Follow', ['111@newsletter'], { delayMs: 0 }),
		(err) => isInvalidRequest(err) && err.message.includes('Follow')
	)
	assert.equal(fake.queries(), 0)
})

test('HB-729 add. 5: a recorded action still dispatches one query per channel', async () => {
	const fake = makeFakePort()
	const newsletter = new NewsletterService(fake.port)
	const outcomes = await newsletter.newsletterBatchAction('follow', ['111@newsletter', '222@newsletter'], { delayMs: 0 })
	assert.deepEqual(outcomes, [
		{ jid: '111@newsletter', ok: true },
		{ jid: '222@newsletter', ok: true }
	])
	assert.equal(fake.queries(), 2)
})

test('HB-729 add. 5: every recorded action dispatches exactly one query', async () => {
	for (const action of ['follow', 'unfollow', 'mute', 'unmute', 'delete']) {
		const fake = makeFakePort()
		const newsletter = new NewsletterService(fake.port)
		const outcomes = await newsletter.newsletterBatchAction(action, ['111@newsletter'], { delayMs: 0 })
		assert.deepEqual(outcomes, [{ jid: '111@newsletter', ok: true }])
		assert.equal(fake.queries(), 1)
	}
})

test('HB-729 add. 5: the pre-existing JID validation still refuses non-channel JIDs', async () => {
	const fake = makeFakePort()
	const newsletter = new NewsletterService(fake.port)
	await assert.rejects(() => newsletter.newsletterBatchAction('follow', ['628222@s.whatsapp.net'], { delayMs: 0 }), isInvalidRequest)
	assert.equal(fake.queries(), 0)
})
