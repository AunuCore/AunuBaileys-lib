// fix329-fix1307 — batch 3.0.29 item 40 (HB-1043 addendum 43):
// sleepBounded armed its bound timer at delayMs + slackMs with
// delayMs clamped to the 32-bit ceiling — the sum overflowed
// Node's timer to 1 ms, so a lawful maximum pacing failed
// every item after the first with service/batch-sleep-failed
// while the host sleep was healthy. The bound now clamps to
// the same ceiling; no overflow warning fires.

import assert from 'node:assert/strict'
import test from 'node:test'

import { NewsletterService } from '../dist/esm/services/newsletter.js'

const node = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) {
		built.content = content
	}

	return built
}

class FakePort {
	constructor() {
		this.sent = []
		this.queries = []
		this.handlers = new Map()
		this.me = { id: '628111@s.whatsapp.net', name: 'Tester' }
	}

	sendNode(sentNode) {
		this.sent.push(sentNode)
	}

	async query(queriedNode) {
		this.queries.push(queriedNode)
		return node('iq', { type: 'result' }, [
			node('result', {}, JSON.stringify({ data: { xwa2_newsletter_join_v2: { id: '111@newsletter' } } }))
		])
	}

	onNode(tag, handler) {
		if (!this.handlers.has(tag)) {
			this.handlers.set(tag, new Set())
		}

		this.handlers.get(tag).add(handler)
		return () => this.handlers.get(tag).delete(handler)
	}

	state() {
		return 'registered'
	}

	creds() {
		return { me: this.me, registrationId: 42 }
	}

	get signal() {
		return undefined
	}

	get identity() {
		return undefined
	}
}

const MAX_TIMER_MS = 2_147_483_647

test('fix1307: a maximum lawful delay no longer fails the batch on a healthy sleep', async () => {
	const warnings = []
	const onWarning = (warning) => {
		if (warning?.name === 'TimeoutOverflowWarning') {
			warnings.push(warning)
		}
	}

	process.on('warning', onWarning)
	try {
		const newsletter = new NewsletterService(new FakePort())
		const sleeps = []
		const outcomes = await newsletter.newsletterBatchAction('follow', ['111@newsletter', '222@newsletter'], {
			delayMs: MAX_TIMER_MS,
			sleep: async (ms) => {
				sleeps.push(ms)
				await new Promise((resolve) => setTimeout(resolve, 30))
			}
		})
		assert.deepEqual(sleeps, [MAX_TIMER_MS])
		assert.deepEqual(outcomes, [
			{ jid: '111@newsletter', ok: true },
			{ jid: '222@newsletter', ok: true }
		])
		assert.deepEqual(warnings, [], 'no timer overflowed')
	} finally {
		process.off('warning', onWarning)
	}
})

test('fix1307 control: a small delay still paces and succeeds', async () => {
	const newsletter = new NewsletterService(new FakePort())
	const outcomes = await newsletter.newsletterBatchAction('follow', ['111@newsletter', '222@newsletter'], {
		delayMs: 100,
		sleep: async () => {}
	})
	assert.deepEqual(outcomes, [
		{ jid: '111@newsletter', ok: true },
		{ jid: '222@newsletter', ok: true }
	])
})
