// fix332-fix1632-channel-status-attribution-spread-guard
// — HB-1004 addendum 382 (batch 3.0.32 item 64):
// applyChannelStatusAttribution spread the content
// without a guard — a throwing own-enumerable getter
// escaped raw instead of the newsletter-status/
// invalid-input verdict. The spread now runs under a
// try that answers the structured refusal.

import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { applyChannelStatusAttribution } from '../dist/esm/services/newsletter-status.js'

const hasCode = (code) => (err) => err instanceof KernelError && err.code === code

test('control: plain content merges the attribution, non-object refuses structured', () => {
	const merged = applyChannelStatusAttribution({ text: { body: 'hi' } })
	assert.deepEqual(Object.keys(merged).sort(), ['channelStatusAttribution', 'text'])
	assert.notEqual(merged.channelStatusAttribution, undefined)
	assert.throws(() => applyChannelStatusAttribution(42), hasCode('newsletter-status/invalid-input'))
})

test('throwing getter content refuses invalid-input, never raw', () => {
	const hostile = {}
	Object.defineProperty(hostile, 'text', {
		enumerable: true,
		get() {
			throw new Error('getter boom')
		}
	})
	assert.throws(() => applyChannelStatusAttribution(hostile), hasCode('newsletter-status/invalid-input'))
})
