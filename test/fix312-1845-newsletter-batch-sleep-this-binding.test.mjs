// fix1845 (HB-775 addendum 21): newsletterBatchAction
// snapshotted the host sleep unbound and called it free, so
// a method sleep keeping pacing state on `this` (the
// options) threw on an undefined receiver and failed one
// channel per batch. The sleep is bound to its options at
// snapshot. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { NewsletterService } from '../dist/esm/services/newsletter.js'

const CHANNELS = ['120363000000000001@newsletter', '120363000000000002@newsletter']

const mexOk = async () => ({
	tag: 'iq',
	attrs: { type: 'result' },
	content: [
		{
			tag: 'result',
			attrs: {},
			content: new TextEncoder().encode(JSON.stringify({ data: { xwa2_newsletter_join_v2: {} } }))
		}
	]
})

test('fix1845: a method sleep runs with the host options as this', async () => {
	const svc = new NewsletterService({ query: mexOk }, new TypedBus())
	const options = {
		delayMs: 1,
		async sleep() {
			this.sleeps = (this.sleeps ?? 0) + 1
		}
	}
	const outcomes = await svc.newsletterBatchAction('follow', CHANNELS, options)
	assert.deepEqual(outcomes.map((o) => o.ok), [true, true])
	assert.equal(options.sleeps, 1, 'the pacing state landed on the host options')
	svc.dispose()
})

test('fix1845 control: a closure sleep still paces the batch', async () => {
	const svc = new NewsletterService({ query: mexOk }, new TypedBus())
	let sleeps = 0
	const outcomes = await svc.newsletterBatchAction('follow', CHANNELS, {
		delayMs: 1,
		sleep: async () => {
			sleeps += 1
		}
	})
	assert.deepEqual(outcomes.map((o) => o.ok), [true, true])
	assert.equal(sleeps, 1)
	svc.dispose()
})
