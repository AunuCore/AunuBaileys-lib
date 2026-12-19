// fix1432 (HB-527 addendum 6): the first push after a
// partial frame expired with no callback registered
// threw the parked expiry error BEFORE absorbing its
// chunk — the byte stream's new bytes vanished with the
// throw and every later frame desynced. The chunk is
// now absorbed and processed first; frames it completes
// wait for the next push, which returns them without a
// re-push.

import assert from 'node:assert/strict'
import test from 'node:test'

import { SessionError } from '../dist/esm/kernel/errors.js'
import { FrameReassembler, frameMessage } from '../dist/esm/kernel/session/index.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const text = (bytes) => new TextDecoder().decode(bytes)
const isTimeout = (err) => err instanceof SessionError && err.code === 'session/frame-reassembly-timeout'

const expirePartial = async (reassembler) => {
	const framed = frameMessage(new TextEncoder().encode('hello'))
	// Header plus two body bytes: a partial frame under deadline.
	assert.deepEqual(reassembler.push(framed.subarray(0, 5)), [])
	await sleep(80)
	return framed
}

test('fix1432: the push surfacing a parked expiry keeps its frame for the next push', async () => {
	const reassembler = new FrameReassembler({ partialFrameTimeoutMs: 30 })
	try {
		const framed = await expirePartial(reassembler)
		assert.throws(() => reassembler.push(framed), isTimeout)
		const frames = reassembler.push(new Uint8Array(0))
		assert.equal(frames.length, 1, 'the frame arrived on the throwing push and must not need a re-push')
		assert.equal(text(frames[0]), 'hello')
	} finally {
		reassembler.dispose()
	}
})

test('fix1432: a partial chunk on the throwing push continues on the next push', async () => {
	const reassembler = new FrameReassembler({ partialFrameTimeoutMs: 30 })
	try {
		const framed = await expirePartial(reassembler)
		assert.throws(() => reassembler.push(framed.subarray(0, 4)), isTimeout)
		const frames = reassembler.push(framed.subarray(4))
		assert.equal(frames.length, 1)
		assert.equal(text(frames[0]), 'hello')
	} finally {
		reassembler.dispose()
	}
})

test('fix1432 control: a fresh reassembler delivers at once, and the callback path never threw', async () => {
	const fresh = new FrameReassembler({ partialFrameTimeoutMs: 30 })
	try {
		const frames = fresh.push(frameMessage(new TextEncoder().encode('hello')))
		assert.equal(frames.length, 1)
		assert.equal(text(frames[0]), 'hello')
	} finally {
		fresh.dispose()
	}

	const seen = []
	const withCallback = new FrameReassembler({
		partialFrameTimeoutMs: 30,
		onPartialFrameTimeout: (err) => seen.push(err.code)
	})
	try {
		const framed = await expirePartial(withCallback)
		assert.deepEqual(seen, ['session/frame-reassembly-timeout'])
		const frames = withCallback.push(framed)
		assert.equal(frames.length, 1, 'with a callback the frame delivers on its own push, as before')
		assert.equal(text(frames[0]), 'hello')
	} finally {
		withCallback.dispose()
	}
})
