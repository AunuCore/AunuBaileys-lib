// fix2106 (HB-982 addendum 248): frameMessage capped only
// at the 24-bit wire length, so a 10-16 MiB payload framed
// and sent as a frame this tree's own FrameReassembler
// declares fatal frame-too-large. The send cap is now the
// receive cap, same verdict. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { FrameReassembler, MAX_FRAME_SIZE, frameMessage } from '../dist/esm/kernel/session/noise.js'

test('fix2106: a payload above the receive cap refuses frame-too-large', () => {
	for (const size of [MAX_FRAME_SIZE + 1, 11 * 1024 * 1024, 0xffffff]) {
		assert.throws(
			() => frameMessage(new Uint8Array(size)),
			(err) => err.code === 'session/frame-too-large',
			`size ${size}`
		)
	}
})

test('fix2106 control: a payload at the receive cap frames and reassembles', () => {
	const payload = new Uint8Array(MAX_FRAME_SIZE)
	payload[0] = 7
	payload[MAX_FRAME_SIZE - 1] = 9
	const framed = frameMessage(payload)
	assert.equal(framed.length, MAX_FRAME_SIZE + 3)
	const frames = new FrameReassembler().push(framed)
	assert.equal(frames.length, 1)
	assert.equal(frames[0].length, MAX_FRAME_SIZE)
	assert.equal(frames[0][0], 7)
	assert.equal(frames[0][MAX_FRAME_SIZE - 1], 9)
})

test('fix2106 control: a small payload frames and reassembles', () => {
	const frames = new FrameReassembler().push(frameMessage(new Uint8Array(1024).fill(3)))
	assert.equal(frames.length, 1)
	assert.equal(frames[0].length, 1024)
})
