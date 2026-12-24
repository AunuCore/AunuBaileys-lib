// fix2496 (HB-888 addendum 6): lawful forward content or
// its inner record carrying definitive failure fields
// still merged the channel attribution, copying the
// refusal into the result. They now refuse
// service/invalid-request; empty refusal fields stay
// lawful. Offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { buildForwardChannelContent } from '../dist/esm/services/newsletter.js'

const hasCode = (code) => (err) => err && err.code === code
const INFO = { newsletterJid: '120363000@newsletter', newsletterName: 'Kanal Uji' }

const contentOf = (refusal, at) => ({
	extendedText: { text: 'halo', ...(at === 'inner' ? refusal : {}) },
	...(at === 'content' ? refusal : {})
})

test('fix2496 control: clean and empty-refusal content merges the attribution', () => {
	for (const refusal of [{}, { error: '', errors: [], acknowledged: true }, { error: 0 }]) {
		for (const at of ['content', 'inner']) {
			const merged = buildForwardChannelContent(contentOf(refusal, at), INFO)
			assert.equal(merged.extendedText.text, 'halo', at)
			assert.equal(merged.extendedText.forwardedNewsletter.newsletterJid, '120363000@newsletter', at)
		}
	}
})

test('fix2496: definitive content or inner refuses service/invalid-request', () => {
	for (const refusal of [{ error: 'forward read failed' }, { acknowledged: false }, { errors: [{ message: 'forward read failed' }] }]) {
		for (const at of ['content', 'inner']) {
			assert.throws(() => buildForwardChannelContent(contentOf(refusal, at), INFO), hasCode('service/invalid-request'), at)
		}
	}
})

test('fix2496 contrast: error-only content keeps the content/invalid-content verdict', () => {
	assert.throws(() => buildForwardChannelContent({ error: 'forward read failed' }, INFO), hasCode('content/invalid-content'))
})
