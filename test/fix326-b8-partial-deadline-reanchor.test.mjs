// fix326-b8-partial-deadline-reanchor.test.mjs — HB-527
// addendum 5 (batch 3.0.26 item 57): the transport's
// partial-frame deadline never re-anchored on frame
// completion — a pipelined stream that always leaves a
// partial tail kept the "partial pending" signal raised
// forever, so the deadline armed on the first partial fired
// against a healthy, actively-completing stream. Frame
// completions now re-anchor the deadline (the transport
// tracks frame boundaries itself, and
// notePartialFramePending accepts an explicit completion
// signal); drip-fed partial bytes earn no credit. Fails when
// the fix is neutralized (toggle-verified).

import assert from 'node:assert/strict'
import { after, test } from 'node:test'

import { WebSocketServer } from 'ws'

import { FrameReassembler } from '../dist/esm/kernel/session/noise.js'
import { WsTransport } from '../dist/esm/kernel/transport/index.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const keepalive = setInterval(() => {}, 1000)
after(() => clearInterval(keepalive))

const frame = (payload) => {
	const out = new Uint8Array(3 + payload.length)
	out[0] = (payload.length >> 16) & 0xff
	out[1] = (payload.length >> 8) & 0xff
	out[2] = payload.length & 0xff
	out.set(payload, 3)
	return out
}

const startRig = async (onConnection) => {
	const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' })
	await new Promise((resolve) => wss.on('listening', resolve))
	wss.on('connection', onConnection)
	return { wss, url: `ws://127.0.0.1:${wss.address().port}` }
}

test('HB-527 add.5: a pipelined stream with partial tails is not terminated', async () => {
	const payload = new Uint8Array(64).fill(0x5a)
	const whole = frame(payload)
	let serverSocket
	const rig = await startRig((socket) => {
		serverSocket = socket
	})
	const transport = new WsTransport({ url: rig.url, partialFrameTimeoutMs: 200 })
	const errors = []
	transport.onError((error) => errors.push(error.code))
	const reassembler = new FrameReassembler()
	let framesSeen = 0
	transport.onData((data) => {
		// Mirror the client's wiring: push, then sync the
		// boolean partial signal.
		const frames = reassembler.push(data)
		framesSeen += frames.length
		transport.notePartialFramePending(reassembler.partialTimeoutPending)
	})
	await transport.connect()
	try {
	// Slice a continuous frame stream at 77-byte boundaries
	// (frame = 67 bytes): every slice completes at least
	// one frame AND leaves a partial tail, so the partial
	// signal never drops — the exact pipelined shape whose
	// deadline never re-anchored. 12 slices over ~720 ms:
	// three deadline budgets of continuous completions.
	const stream = new Uint8Array(whole.length * 40)
	for (let index = 0; index < 40; index += 1) {
		stream.set(whole, index * whole.length)
	}

	let offset = 0
	for (let round = 0; round < 12; round += 1) {
		serverSocket.send(stream.subarray(offset, offset + 77))
		offset += 77
		await sleep(60)
		assert.equal(reassembler.partialTimeoutPending, true, 'the partial tail must never clear mid-stream')
	}

	await sleep(50)
	assert.ok(framesSeen >= 10, `expected at least 10 completed frames, saw ${framesSeen}`)
	assert.deepEqual(errors, [])
	assert.equal(transport.state, 'open')
	} finally {
		transport.dispose()
		reassembler.dispose()
		rig.wss.close()
	}
})

test('HB-527 add.5 control: a drip-fed partial frame still times out', async () => {
	const payload = new Uint8Array(64).fill(0x5a)
	const whole = frame(payload)
	let serverSocket
	const rig = await startRig((socket) => {
		serverSocket = socket
	})
	const transport = new WsTransport({ url: rig.url, partialFrameTimeoutMs: 200 })
	const errors = []
	transport.onError((error) => errors.push(error.code))
	const reassembler = new FrameReassembler()
	transport.onData((data) => {
		reassembler.push(data)
		transport.notePartialFramePending(reassembler.partialTimeoutPending)
	})
	await transport.connect()
	try {
	// Drip partial bytes that never complete a frame.
	for (let round = 0; round < 8; round += 1) {
		serverSocket.send(whole.subarray(round * 4, round * 4 + 4))
		await sleep(60)
	}

	await sleep(300)
	assert.ok(errors.includes('transport/partial-frame-timeout'), `expected a partial-frame-timeout, saw ${errors.join(',')}`)
	} finally {
		transport.dispose()
		reassembler.dispose()
		rig.wss.close()
	}
})
