// fix321-newsletter-picture-bytes-gate.test.mjs — batch 3.0.21 items 80+83
// HB-1004 addendum 188: updateNewsletterPicture gated on the plain
// .length, so a 0-byte view with a shadowed length uploaded
// fabricated bytes and a Proxy-wrapped view threw raw.
// HB-982 addendum 103: no size cap stood before the base64 encode —
// 20 MiB departed as a 27.9 MB body. The gate now measures
// intrinsically, copies intrinsically, and caps the image at the
// sticker-class 5 MiB before encoding.

import assert from 'node:assert/strict'
import test from 'node:test'

import { NewsletterService } from '../dist/esm/services/newsletter.js'

const isInvalidRequest = (err) => err?.code === 'service/invalid-request'

const mexVariablesOf = (node) => JSON.parse(new TextDecoder().decode(node.content[0].content)).variables

const makeNewsletter = () => {
	const queries = []
	const events = []
	const port = {
		async query(node) {
			queries.push(node)
			return {
				tag: 'iq',
				attrs: { type: 'result' },
				content: [{ tag: 'result', attrs: {}, content: Buffer.from(JSON.stringify({ data: { xwa2_newsletter_update: {} } })) }]
			}
		},
		sendNode: () => {},
		onNode: () => () => {},
		state: () => 'open',
		creds: () => undefined,
		signal: undefined,
		identity: undefined
	}
	const bus = {
		emit(event, payload) {
			events.push([event, payload])
		},
		on: () => () => {}
	}
	return { newsletter: new NewsletterService(port, bus), queries, events }
}

test('HB-1004 add. 188: a 0-byte view with a shadowed length uploads nothing', async () => {
	const { newsletter, queries, events } = makeNewsletter()
	const shadowed = new Uint8Array(0)
	Object.defineProperty(shadowed, 'length', { value: 5 })
	await assert.rejects(() => newsletter.updateNewsletterPicture('123@newsletter', shadowed), isInvalidRequest)
	assert.equal(queries.length, 0)
	assert.equal(events.length, 0)
})

test('HB-1004 add. 188: a Proxy-wrapped view takes the structured refusal, never a raw throw', async () => {
	const { newsletter, queries } = makeNewsletter()
	const proxy = new Proxy(new Uint8Array([1, 2, 3]), {})
	await assert.rejects(() => newsletter.updateNewsletterPicture('123@newsletter', proxy), isInvalidRequest)
	assert.equal(queries.length, 0)
})

test('HB-982 add. 103: an image past the 5 MiB cap is refused before any encode', async () => {
	const { newsletter, queries } = makeNewsletter()
	const oversized = new Uint8Array(5 * 1024 * 1024 + 1)
	await assert.rejects(() => newsletter.updateNewsletterPicture('123@newsletter', oversized), isInvalidRequest)
	assert.equal(queries.length, 0)
})

test('HB-1004 add. 188 / HB-982 add. 103: a small image still updates with its own bytes (control)', async () => {
	const { newsletter, queries, events } = makeNewsletter()
	const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xd9])
	await newsletter.updateNewsletterPicture('123@newsletter', bytes)
	assert.equal(queries.length, 1)
	assert.equal(mexVariablesOf(queries[0]).updates.picture, Buffer.from(bytes).toString('base64'))
	assert.deepEqual(events, [['newsletter-settings.update', { jid: '123@newsletter', settings: { picture: 'updated' } }]])
})

test('HB-982 add. 103: an image exactly at the cap still updates', async () => {
	const { newsletter, queries } = makeNewsletter()
	await newsletter.updateNewsletterPicture('123@newsletter', new Uint8Array(5 * 1024 * 1024))
	assert.equal(queries.length, 1)
})
