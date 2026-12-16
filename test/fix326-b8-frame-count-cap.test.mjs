// fix326-b8-frame-count-cap.test.mjs — HB-515 addendum 1
// (batch 3.0.26 item 56): FrameReassembler bounded bytes but
// not frame count — one chunk tiled with [0, 0, 1, X] patterns
// completed hundreds of thousands of one-byte frames in a
// single push(). One push now completes at most 1024 frames;
// past that the stream fails with session/bad-frame. Fails
// when the fix is neutralized (toggle-verified).

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { FrameReassembler } from '../dist/esm/kernel/session/noise.js'

const tinyFrames = (count) => {
	const out = new Uint8Array(count * 4)
	for (let index = 0; index < count; index += 1) {
		out[index * 4] = 0
		out[index * 4 + 1] = 0
		out[index * 4 + 2] = 1
		out[index * 4 + 3] = 0xaa
	}

	return out
}

test('HB-515 add.1: one push completing more than the frame cap fails bad-frame', () => {
	const reassembler = new FrameReassembler()
	assert.throws(
		() => reassembler.push(tinyFrames(5000)),
		(error) => error?.code === 'session/bad-frame'
	)
	reassembler.dispose()
})

test('HB-515 add.1 control: a push under the cap returns every frame', () => {
	const reassembler = new FrameReassembler()
	const frames = reassembler.push(tinyFrames(100))
	assert.equal(frames.length, 100)
	assert.ok(frames.every((frame) => frame.length === 1 && frame[0] === 0xaa))
	reassembler.dispose()
})
