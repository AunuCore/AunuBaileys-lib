// fix2048 (HB-676 addendum 236): the batch pacing sleep contract
// is Promise<void>; a non-void ack (false/null included) was read
// as slept, so the next channel departed at once with outcome ok.
// It now carries service/batch-sleep-failed like a throwing
// sleep. Fully offline.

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

for (const ack of [0, '', 'ERR', true, Number.NaN, [], {}, false, null]) {
	test(`fix2048: a sleep ack of ${Array.isArray(ack) ? '[]' : String(ack)} fails the paced channel`, async () => {
		const svc = new NewsletterService({ query: mexOk }, new TypedBus())
		try {
			const outcomes = await svc.newsletterBatchAction('follow', CHANNELS, { delayMs: 1, sleep: async () => ack })
			assert.deepEqual(outcomes.map((o) => o.ok), [true, false])
			assert.equal(outcomes[1].errorCode, 'service/batch-sleep-failed')
		} finally {
			svc.dispose()
		}
	})
}

test('fix2048 control: a void sleep ack still paces the batch to ok', async () => {
	const svc = new NewsletterService({ query: mexOk }, new TypedBus())
	try {
		let sleeps = 0
		const outcomes = await svc.newsletterBatchAction('follow', CHANNELS, {
			delayMs: 1,
			sleep: async () => { sleeps += 1 }
		})
		assert.deepEqual(outcomes.map((o) => o.ok), [true, true])
		assert.equal(sleeps, 1)
	} finally {
		svc.dispose()
	}
})
