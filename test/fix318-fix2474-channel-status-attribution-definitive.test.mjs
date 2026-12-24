// fix2474 (HB-982 addendum 270): lawful content
// carrying a definitive failure field received the
// channel-status attribution and the field rode along in
// the spread; even error-only content resolved. A
// definitive content record or inner shape now refuses
// newsletter-status/invalid-input. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { applyChannelStatusAttribution } from '../dist/esm/services/newsletter-status.js'

const invalidInput = (err) => err && err.code === 'newsletter-status/invalid-input'
const definitive = [{ error: 'content failed' }, { acknowledged: false }, { errors: ['content failed'] }]

test('fix2474 control: empty refusal spellings still receive the attribution', () => {
	const result = applyChannelStatusAttribution({ text: 'hi', error: 0, errors: [], acknowledged: true })
	assert.equal(result.text, 'hi')
	assert.deepEqual(result.channelStatusAttribution.statusAttributions, [{ type: 9 }])
	assert.equal(result.channelStatusAttribution.featureEligibilities.canBeReshared, true)

	const inner = applyChannelStatusAttribution({ extendedText: { text: 'hi', error: '', errors: [] } })
	assert.equal(inner.extendedText.text, 'hi')
	assert.deepEqual(inner.channelStatusAttribution.statusAttributions, [{ type: 9 }])
})

test('fix2474: a definitive content record refuses invalid-input', () => {
	for (const extra of definitive) {
		assert.throws(() => applyChannelStatusAttribution(Object.assign({ text: 'hi' }, extra)), invalidInput, JSON.stringify(extra))
	}
})

test('fix2474: a definitive inner shape refuses invalid-input', () => {
	for (const extra of definitive) {
		assert.throws(
			() => applyChannelStatusAttribution({ extendedText: Object.assign({ text: 'hi' }, extra) }),
			invalidInput,
			JSON.stringify(extra)
		)
		const mentions = ['12345@s.whatsapp.net']
		Object.assign(mentions, extra)
		assert.throws(() => applyChannelStatusAttribution({ text: 'hi', mentions }), invalidInput, JSON.stringify(extra))
	}
})

test('fix2474 contrast: error-only content refuses the same way', () => {
	assert.throws(() => applyChannelStatusAttribution({ error: 'content failed' }), invalidInput)
})
