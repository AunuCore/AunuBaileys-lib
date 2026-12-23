// fix1921 (HB-1015 addendum 74): the six newsletter mutation
// callers discarded the Mex payload, so a false/null payload
// still emitted success for a mutation that never landed. A
// false/null mutation payload now refuses invalid-response
// before any emit; an object payload stays lawful. Offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { NewsletterService } from '../dist/esm/services/newsletter.js'

const CHANNEL = '120363000000000001@newsletter'
const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })

const makeNewsletter = (payload) => {
	const bus = new TypedBus()
	const emits = []
	for (const event of ['newsletter.status', 'newsletter-settings.update', 'newsletter-participants.update']) {
		bus.on(event, () => emits.push(event))
	}
	const port = {
		sendNode: () => {},
		onNode: () => () => {},
		query: async () => {
			const data = {
				xwa2_newsletter_delete_v2: payload,
				xwa2_newsletter_update: payload,
				xwa2_newsletter_join_v2: payload,
				xwa2_newsletter_leave_v2: payload,
				xwa2_newsletter_mute_v2: payload,
				xwa2_newsletter_unmute_v2: payload
			}
			return node('iq', { type: 'result' }, [node('result', {}, JSON.stringify({ data }))])
		}
	}
	return { newsletter: new NewsletterService(port, bus), emits }
}

const mutations = (newsletter) => [
	() => newsletter.deleteNewsletter(CHANNEL),
	() => newsletter.updateNewsletterName(CHANNEL, 'Baru'),
	() => newsletter.followNewsletter(CHANNEL),
	() => newsletter.unfollowNewsletter(CHANNEL),
	() => newsletter.muteNewsletter(CHANNEL),
	() => newsletter.unmuteNewsletter(CHANNEL)
]

for (const payload of [false, null]) {
	test(`fix1921: a mutation payload of ${String(payload)} refuses all six mutations, no emit`, async () => {
		const { newsletter, emits } = makeNewsletter(payload)
		for (const run of mutations(newsletter)) {
			await assert.rejects(run(), (err) => err.code === 'service/invalid-response')
		}
		assert.equal(emits.length, 0, 'no success emit behind a refused mutation')
		newsletter.dispose()
	})
}

test('fix1921 control: an object mutation payload still resolves and emits', async () => {
	const { newsletter, emits } = makeNewsletter({ id: CHANNEL })
	for (const run of mutations(newsletter)) {
		await run()
	}
	assert.equal(emits.length, 6)
	newsletter.dispose()
})
