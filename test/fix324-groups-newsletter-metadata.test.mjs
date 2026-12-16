// fix324-groups-newsletter-metadata.test.mjs — batch
// 3.0.24 items 91/98 (HB-982 addendum 114, HB-882
// addendum 1): parseNewsletterMetadata surfaced wire text
// uncapped and unbound, and a createNewsletter parse
// failure carried no recovery context even though the
// channel may already exist server-side. Trials fail
// without the fix; controls pin healthy metadata.

import assert from 'node:assert/strict'
import test from 'node:test'

import { NewsletterService, parseNewsletterMetadata } from '../dist/esm/services/newsletter.js'

const CHANNEL = '120363000000000111@newsletter'

const rawMetadata = (overrides = {}) => ({
	id: CHANNEL,
	thread_metadata: {
		name: { text: 'Kanal Uji' },
		description: { text: 'Deskripsi kanal' },
		invite: 'AbC123xYz',
		verification: 'VERIFIED',
		...overrides
	}
})

test('item 91: an overlong wire name is refused, not surfaced', () => {
	// Batch 3.0.26 item 115 (HB-896 addendum 2) superseded the
	// fabricated name:'' — a refused name is now omitted.
	const metadata = parseNewsletterMetadata(rawMetadata({ name: { text: 'x'.repeat(100000) } }))
	assert.equal('name' in metadata, false)
	const capped = parseNewsletterMetadata(rawMetadata({ name: { text: 'y'.repeat(4097) } }))
	assert.equal('name' in capped, false)
	const atCap = parseNewsletterMetadata(rawMetadata({ name: { text: 'z'.repeat(4096) } }))
	assert.equal(atCap.name.length, 4096, 'control: text at the cap surfaces')
})

test('item 91: an overlong or control-carrying description is omitted', () => {
	const overlong = parseNewsletterMetadata(rawMetadata({ description: { text: 'd'.repeat(5000) } }))
	assert.equal('description' in overlong, false)
	const bidi = parseNewsletterMetadata(rawMetadata({ description: { text: 'teks \u202E jahat' } }))
	assert.equal('description' in bidi, false)
	const multiline = parseNewsletterMetadata(rawMetadata({ description: { text: 'satu\ndua' } }))
	assert.equal(multiline.description, 'satu\ndua', 'control: multiline text stays legal')
})

test('item 91: invite and verification bind to their recorded shapes', () => {
	const garbageInvite = parseNewsletterMetadata(rawMetadata({ invite: 'not a code!' }))
	assert.equal('invite' in garbageInvite, false)
	const garbageVerification = parseNewsletterMetadata(rawMetadata({ verification: 'VERIFIED NOW' }))
	assert.equal('verification' in garbageVerification, false)
	const healthy = parseNewsletterMetadata(rawMetadata())
	assert.equal(healthy.invite, 'AbC123xYz', 'control: a recorded invite surfaces')
	assert.equal(healthy.verification, 'VERIFIED', 'control: a clean verification surfaces')
	assert.equal(healthy.name, 'Kanal Uji')
})

test('item 98: a createNewsletter parse failure carries recovery context', async () => {
	const port = {
		onNode: () => () => {},
		sendNode: () => {},
		query: async () => ({
			tag: 'iq',
			attrs: { type: 'result' },
			content: [{ tag: 'result', attrs: {}, content: Buffer.from(JSON.stringify({ data: { xwa2_newsletter_create: { thread_metadata: {} } } })) }]
		})
	}
	const newsletter = new NewsletterService(port)
	await assert.rejects(
		() => newsletter.createNewsletter('Kanal Baru'),
		(err) =>
			err?.code === 'service/invalid-response' &&
			err.context?.possiblyCreated === true &&
			err.context?.recovery === 'fetchSubscribedNewsletters' &&
			err.context?.name === 'Kanal Baru'
	)
})

test('item 98 control: a healthy create resolves metadata', async () => {
	const port = {
		onNode: () => () => {},
		sendNode: () => {},
		query: async () => ({
			tag: 'iq',
			attrs: { type: 'result' },
			content: [
				{
					tag: 'result',
					attrs: {},
					content: Buffer.from(
						JSON.stringify({
							data: {
								xwa2_newsletter_create: {
									id: CHANNEL,
									thread_metadata: { name: { text: 'Kanal Baru' } }
								}
							}
						})
					)
				}
			]
		})
	}
	const newsletter = new NewsletterService(port)
	const metadata = await newsletter.createNewsletter('Kanal Baru')
	assert.equal(metadata.id, CHANNEL)
	assert.equal(metadata.name, 'Kanal Baru')
})
