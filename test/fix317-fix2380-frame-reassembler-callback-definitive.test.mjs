// fix2380 (HB-527 addendum 11): a lawful expiry callback
// carrying a definitive field was accepted and bound. It now
// refuses bad-frame-options at construction.

import assert from 'node:assert/strict'
import test from 'node:test'

import { FrameReassembler } from '../dist/esm/kernel/session/noise.js'

const badOptions = (err) => err.code === 'session/bad-frame-options'
const refusedCallback = (field, value) => {
	const callback = () => {}
	callback[field] = value
	return callback
}

test('fix2380: definitive onPartialFrameTimeout refuses construction', () => {
	assert.throws(() => new FrameReassembler({ onPartialFrameTimeout: refusedCallback('error', 'read failed') }), badOptions)
	assert.throws(() => new FrameReassembler({ onPartialFrameTimeout: refusedCallback('acknowledged', false) }), badOptions)
	assert.throws(
		() => new FrameReassembler({ onPartialFrameTimeout: refusedCallback('errors', [{ message: 'read failed' }]) }),
		badOptions
	)
})

test('fix2380 control: plain and empty-field callbacks construct', () => {
	const plain = new FrameReassembler({ onPartialFrameTimeout: () => {} })
	plain.dispose()
	const empty = () => {}
	empty.error = ''
	empty.errors = []
	empty.acknowledged = true
	const withEmpty = new FrameReassembler({ onPartialFrameTimeout: empty })
	withEmpty.dispose()
})

test('fix2380 contrast: error-only callback keeps bad-frame-options', () => {
	assert.throws(() => new FrameReassembler({ onPartialFrameTimeout: { error: 'read failed' } }), badOptions)
})
