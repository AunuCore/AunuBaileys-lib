// fix326-b7-newsletter-insights-domain — batch 3.0.26
// item 106 (HB-1018 addendum 108): fetchInsights sent
// internal-space metric labels the response parser
// rejected whole. One metric-label domain now binds
// both sides. Trials fail without the fix; controls
// pin clean metrics and forbidden-byte refusals.

import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { NewsletterService, parseNewsletterInsights } from '../dist/esm/services/newsletter.js'

const hasCode = (code) => (err) => err instanceof KernelError && err.code === code
const CHANNEL = '120363999999999999@newsletter'
const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })

class FakePort {
	constructor() {
		this.queries = []
		this.responder = null
	}

	sendNode() {}

	onNode() {
		return () => {}
	}

	async query(queried) {
		this.queries.push(queried)
		return this.responder(queried)
	}

	creds() {
		return { me: { id: '628111@s.whatsapp.net' } }
	}
}

test('item 106: an internal-space metric round-trips request and response', async () => {
	const port = new FakePort()
	port.responder = () =>
		node('iq', { type: 'result' }, [
			node('result', {}, JSON.stringify({ data: { xwa2_newsletter_insights: [{ metric: 'daily views', value: 3 }, { metric: 'views', value: 5 }] } }))
		])
	const newsletter = new NewsletterService(port)
	const insights = await newsletter.fetchInsights(CHANNEL, ['daily views', 'views'])
	assert.deepEqual(insights, [
		{ metric: 'daily views', value: 3 },
		{ metric: 'views', value: 5 }
	])
	newsletter.dispose()
})

test('item 106: controls — clean metrics parse, forbidden bytes refuse on both sides', async () => {
	assert.deepEqual(parseNewsletterInsights([{ metric: 'views', value: 3 }]), [{ metric: 'views', value: 3 }])
	assert.throws(() => parseNewsletterInsights([{ metric: 'ab', value: 3 }]), hasCode('service/invalid-response'))
	const port = new FakePort()
	port.responder = () => node('iq', { type: 'result' }, [node('result', {}, JSON.stringify({ data: { xwa2_newsletter_insights: [] } }))])
	const newsletter = new NewsletterService(port)
	await assert.rejects(() => newsletter.fetchInsights(CHANNEL, ['ab']), hasCode('service/invalid-request'))
	newsletter.dispose()
})
