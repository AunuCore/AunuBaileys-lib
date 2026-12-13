// fix321-newsletter-jid-canonical.test.mjs — batch 3.0.21 item 72
// HB-849 addendum 14: newsletter outbound/parse/vote-poll jids had no
// canonical userpart check — leading-zero and non-digit spellings
// departed verbatim as ghost newsletter_id values and resolved as
// success. Outbound spellings now canonicalise (leading zeros and a
// device suffix drop, a bare digit id keys as its channel address)
// and anything naming no canonical channel is refused; the parse
// side binds strictly like the notification side already did.

import assert from 'node:assert/strict'
import test from 'node:test'

import { NewsletterService, normalizeForwardedNewsletterInfo, parseNewsletterMetadata } from '../dist/esm/services/newsletter.js'
import { NewsletterVotePoll } from '../dist/esm/services/newsletter-vote-poll.js'

const isInvalidRequest = (err) => err?.code === 'service/invalid-request'
const isInvalidResponse = (err) => err?.code === 'service/invalid-response'

const mexVariablesOf = (node) => JSON.parse(new TextDecoder().decode(node.content[0].content)).variables

const makeMexPort = (dataFor) => {
	const queries = []
	const port = {
		async query(node) {
			queries.push(node)
			const data = dataFor ? dataFor(node) : {}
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
	return { port, queries }
}

test('HB-849 add. 14: followNewsletter canonicalises a leading-zero channel id on the wire', async () => {
	const fake = makeMexPort(() => ({ xwa2_newsletter_join_v2: {} }))
	const newsletter = new NewsletterService(fake.port)
	await newsletter.followNewsletter('00120363091111111111@newsletter')
	assert.equal(fake.queries.length, 1)
	assert.equal(mexVariablesOf(fake.queries[0]).newsletter_id, '120363091111111111@newsletter')
})

test('HB-849 add. 14: followNewsletter refuses a non-digit channel id and sends nothing', async () => {
	const fake = makeMexPort(() => ({ xwa2_newsletter_join_v2: {} }))
	const newsletter = new NewsletterService(fake.port)
	await assert.rejects(() => newsletter.followNewsletter('abc@newsletter'), isInvalidRequest)
	await assert.rejects(() => newsletter.followNewsletter('628111@s.whatsapp.net'), isInvalidRequest)
	await assert.rejects(() => newsletter.followNewsletter(`${'1'.repeat(33)}@newsletter`), isInvalidRequest)
	assert.equal(fake.queries.length, 0)
})

test('HB-849 add. 14: a bare digit id keys as its channel address, a device suffix drops', async () => {
	const fake = makeMexPort(() => ({ xwa2_newsletter_join_v2: {} }))
	const newsletter = new NewsletterService(fake.port)
	await newsletter.followNewsletter('00123')
	assert.equal(mexVariablesOf(fake.queries[0]).newsletter_id, '123@newsletter')
	await newsletter.followNewsletter('456:7@newsletter')
	assert.equal(mexVariablesOf(fake.queries[1]).newsletter_id, '456@newsletter')
})

test('HB-849 add. 14: canonical channel ids still depart unchanged (control)', async () => {
	const fake = makeMexPort(() => ({ xwa2_newsletter_join_v2: {} }))
	const newsletter = new NewsletterService(fake.port)
	await newsletter.followNewsletter('120363111@newsletter')
	assert.equal(mexVariablesOf(fake.queries[0]).newsletter_id, '120363111@newsletter')
})

test('HB-849 add. 14: reactToMessage and fetchMessages bind the canonical channel target', async () => {
	const fake = makeMexPort(() => ({}))
	const newsletter = new NewsletterService(fake.port)
	await assert.rejects(() => newsletter.reactToMessage('abc@newsletter', 'M1', 'x'), isInvalidRequest)
	assert.equal(fake.queries.length, 0)
	await assert.rejects(() => newsletter.fetchMessages('abc@newsletter', 10), isInvalidRequest)
	assert.equal(fake.queries.length, 0)
})

test('HB-849 add. 14: batch entries dedupe by canonical channel and refuse ghosts', async () => {
	const fake = makeMexPort(() => ({ xwa2_newsletter_join_v2: {} }))
	const newsletter = new NewsletterService(fake.port)
	const outcomes = await newsletter.newsletterBatchAction('follow', ['00111@newsletter', '111@newsletter'], { delayMs: 0 })
	assert.deepEqual(outcomes, [{ jid: '111@newsletter', ok: true }])
	assert.equal(fake.queries.length, 1)
	await assert.rejects(
		() => newsletter.newsletterBatchAction('follow', ['abc@newsletter'], { delayMs: 0 }),
		isInvalidRequest
	)
	assert.equal(fake.queries.length, 1)
})

test('HB-849 add. 14: forwarded attribution canonicalises its channel jid and refuses ghosts', () => {
	const normalized = normalizeForwardedNewsletterInfo({ newsletterJid: '00123@newsletter', newsletterName: 'Chan' })
	assert.equal(normalized.newsletterJid, '123@newsletter')
	assert.throws(
		() => normalizeForwardedNewsletterInfo({ newsletterJid: 'abc@newsletter', newsletterName: 'Chan' }),
		isInvalidRequest
	)
})

test('HB-849 add. 14: metadata parse binds the channel id strictly', () => {
	assert.equal(parseNewsletterMetadata({ id: '120363111@newsletter' }).id, '120363111@newsletter')
	assert.equal(parseNewsletterMetadata({ id: '120363111' }).id, '120363111@newsletter')
	assert.equal(parseNewsletterMetadata({ id: '120363111:3@newsletter' }).id, '120363111@newsletter')
	assert.throws(() => parseNewsletterMetadata({ id: '00123@newsletter' }), isInvalidResponse)
	assert.throws(() => parseNewsletterMetadata({ id: 'abc@newsletter' }), isInvalidResponse)
	assert.throws(() => parseNewsletterMetadata({ id: '00123' }), isInvalidResponse)
	assert.throws(() => parseNewsletterMetadata({ id: `${'1'.repeat(33)}@newsletter` }), isInvalidResponse)
})

test('HB-849 add. 14: a poll vote canonicalises its channel jid and refuses ghosts', async () => {
	const votes = []
	const voter = new NewsletterVotePoll(async (vote) => {
		votes.push(vote)
		return { acknowledged: true }
	})
	const receipt = await voter.vote('00123@newsletter', { serverId: 'S1', options: ['A'] })
	assert.equal(receipt.jid, '123@newsletter')
	assert.equal(votes[0].jid, '123@newsletter')
	await assert.rejects(
		() => voter.vote('abc@newsletter', { serverId: 'S1', options: ['A'] }),
		(err) => err?.code === 'runtime/newsletter-vote-invalid-target'
	)
	assert.equal(votes.length, 1)
})
