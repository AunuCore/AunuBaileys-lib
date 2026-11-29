// Fix 3.0.2 regression tests for the transport/session framing layer:
// SCAN-T1 (WsTransport accepted WebSocket messages of any size — the
// 10 MiB frame cap only bit after a whole message was received and
// copied), SCAN-T2 (FrameReassembler re-copied its whole pending
// buffer on every push, making segmentation by a peer quadratic), and
// SCAN-T3 (returned frames were subarrays retaining the whole merged
// stream buffer). Fully offline: in-process reassembler + a loopback
// WebSocket server.

import assert from 'node:assert/strict'
import test from 'node:test'

import { WebSocketServer } from 'ws'

import { FrameReassembler, MAX_FRAME_SIZE } from '../dist/esm/kernel/session/index.js'
import { WsTransport } from '../dist/esm/kernel/transport/index.js'

const frame = (payload) => {
	const out = new Uint8Array(3 + payload.length)
	out[0] = (payload.length >> 16) & 0xff
	out[1] = (payload.length >> 8) & 0xff
	out[2] = payload.length & 0xff
	out.set(payload, 3)
	return out
}

const feedInChunks = (reassembler, bytes, chunkSize) => {
	const frames = []
	for (let offset = 0; offset < bytes.length; offset += chunkSize) {
		frames.push(...reassembler.push(bytes.subarray(offset, offset + chunkSize)))
	}

	return frames
}

// ---- SCAN-T2/T3: reassembler correctness, ownership, cost --------------------

test('SCAN-T2: frames reassemble identically under any segmentation', () => {
	const payloadA = new TextEncoder().encode('first frame')
	const payloadB = new Uint8Array(100_000)
	for (let i = 0; i < payloadB.length; i += 1) {
		payloadB[i] = i % 251
	}

	const stream = new Uint8Array(frame(payloadA).length + 3 + frame(payloadB).length)
	let at = 0
	stream.set(frame(payloadA), at)
	at += frame(payloadA).length
	// A zero-length header in the middle of the stream is skipped.
	stream.set(new Uint8Array(3), at)
	at += 3
	stream.set(frame(payloadB), at)

	for (const chunkSize of [1, 7, 256, 65_536, stream.length]) {
		const frames = feedInChunks(new FrameReassembler(), stream, chunkSize)
		assert.equal(frames.length, 2, `chunk size ${chunkSize}`)
		assert.deepEqual(frames[0], payloadA)
		assert.deepEqual(frames[1], payloadB)
	}
})

test('SCAN-T3: a returned frame owns exactly its own bytes', () => {
	const payloadA = new TextEncoder().encode('aaaaaaaaaa')
	const payloadB = new TextEncoder().encode('bbbbbbbbbb')
	const stream = new Uint8Array(frame(payloadA).length + frame(payloadB).length)
	stream.set(frame(payloadA), 0)
	stream.set(frame(payloadB), frame(payloadA).length)

	const frames = new FrameReassembler().push(stream)
	assert.equal(frames.length, 2)
	for (const produced of frames) {
		assert.equal(produced.buffer.byteLength, produced.length, 'a frame must not retain the merged stream buffer')
	}
})

test('SCAN-T2: a large frame in small chunks completes without quadratic copying', () => {
	const payload = new Uint8Array(2 * 1024 * 1024)
	for (let i = 0; i < payload.length; i += 1) {
		payload[i] = (i * 7) % 253
	}

	const bytes = frame(payload)
	const started = performance.now()
	const frames = feedInChunks(new FrameReassembler(), bytes, 256)
	const elapsedMs = performance.now() - started
	assert.equal(frames.length, 1)
	assert.deepEqual(frames[0], payload)
	// The pre-fix merge-per-push design needed ~6.4s for this exact
	// shape; the segment design is linear and lands far under this
	// bound even on a loaded machine.
	assert.ok(elapsedMs < 1500, `reassembly took ${elapsedMs.toFixed(0)}ms`)
})

test('SCAN-T2: the oversize-header behaviour is unchanged (fatal, pending dropped)', () => {
	const reassembler = new FrameReassembler()
	const oversize = new Uint8Array(3)
	const declared = MAX_FRAME_SIZE + 1
	oversize[0] = (declared >> 16) & 0xff
	oversize[1] = (declared >> 8) & 0xff
	oversize[2] = declared & 0xff
	assert.throws(
		() => reassembler.push(oversize),
		(err) => err.code === 'session/frame-too-large' && err.context?.fatal === true
	)
	assert.equal(reassembler.bufferedBytes, 0)
	const frames = reassembler.push(frame(new TextEncoder().encode('still alive')))
	assert.equal(frames.length, 1)
	assert.deepEqual(frames[0], new TextEncoder().encode('still alive'))
})

test('SCAN-T2: bufferedBytes tracks a partial frame across segmentations', () => {
	const reassembler = new FrameReassembler()
	const bytes = frame(new Uint8Array(1000).fill(3))
	assert.deepEqual(reassembler.push(bytes.subarray(0, 100)), [])
	assert.equal(reassembler.bufferedBytes, 100)
	assert.equal(reassembler.push(bytes.subarray(100)).length, 1)
	assert.equal(reassembler.bufferedBytes, 0)
})

// ---- SCAN-T1: transport message-size cap --------------------------------------

test('SCAN-T1: a WebSocket message above the inbound cap is never delivered; the connection fails instead', async () => {
	const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' })
	await new Promise((resolve) => wss.on('listening', resolve))
	const port = wss.address().port
	wss.on('connection', (socket) => {
		socket.send(new TextEncoder().encode('small hello'))
		socket.send(new Uint8Array(20 * 1024 * 1024).fill(1))
	})

	const transport = new WsTransport({ url: `ws://127.0.0.1:${port}` })
	const received = []
	let closed = false
	let errored = false
	transport.onData((data) => received.push(data))
	transport.onClose(() => {
		closed = true
	})
	transport.onError(() => {
		errored = true
	})
	try {
		await transport.connect()
		const deadline = Date.now() + 10_000
		while (!closed && !errored && Date.now() < deadline) {
			await new Promise((resolve) => setTimeout(resolve, 25))
		}

		assert.ok(closed || errored, 'the oversized message must fail the connection')
		assert.equal(received.length, 1, 'only the small message may be delivered')
		assert.deepEqual(new TextDecoder().decode(received[0]), 'small hello')
	} finally {
		await transport.dispose()
		await new Promise((resolve) => wss.close(resolve))
	}
})
