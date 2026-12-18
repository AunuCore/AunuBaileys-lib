// fix329-newsletter-sleep-bound-overflow.test.mjs —
// batch 3.0.29 item 59 (HB-963 addendum 3, fix1326): the
// batch sleep bound timer was delayMs + slackMs with
// delayMs clamped to the 32-bit ceiling but the sum not
// — at delayMs = 2_147_483_647 the bound overflowed
// Node's timer to 1 ms and failed a healthy sleep. The
// slack is now capped by the headroom under the ceiling
// (the fix1307 clamp at the same site), so the bound sum
// never overflows.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { NewsletterService } from '../dist/esm/services/newsletter.js'

const node = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) built.content = content
	return built
}
const iqResult = (content) => node('iq', { type: 'result' }, content)

const runBatch = async (delayMs) => {
	const port = {
		sendNode: () => {},
		query: async () => iqResult([node('result', {}, JSON.stringify({ data: { xwa2_newsletter_join_v2: { id: '111@newsletter' } } }))]),
		onNode: () => () => {},
		creds: () => ({ me: { id: '628111@s.whatsapp.net' } })
	}
	const svc = new NewsletterService(port)
	const sleep = () => new Promise((resolve) => setTimeout(resolve, 40))
	return svc.newsletterBatchAction('follow', ['111@newsletter', '222@newsletter'], { delayMs, sleep })
}

test('fix1326: a healthy sleep at the maximum delay is not failed by an overflowed bound', async () => {
	let overflowWarnings = 0
	const onWarning = (warning) => {
		if (warning.name === 'TimeoutOverflowWarning') overflowWarnings += 1
	}
	process.on('warning', onWarning)
	try {
		const outcomes = await runBatch(2_147_483_647)
		assert.equal(outcomes[1].ok, true, `the second item must succeed (got ${JSON.stringify(outcomes[1])})`)
		assert.equal(overflowWarnings, 0, 'no timer may overflow')
	} finally {
		process.off('warning', onWarning)
	}
})

test('fix1326 control: an ordinary delay still paces the batch', async () => {
	const outcomes = await runBatch(1000)
	assert.equal(outcomes[1].ok, true)
})
