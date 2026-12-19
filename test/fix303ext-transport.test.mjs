// Regression tests for HB-527 add.1: a partial frame plus pong-only
// traffic wedged the session `open` forever. The transport watchdog
// only fired after 3 keepalive intervals with NO activity, and pongs
// count as activity, so a peer that sent part of a frame and then only
// answered pings kept lastActivityAt fresh indefinitely — while the
// FrameReassembler had no deadline at all, so the incomplete frame
// never completed, never errored, and never let the session close.
//
// The fix bounds reassembly in both assigned layers: FrameReassembler
// expires a partial frame after a sanitized deadline (fatal structured
// SessionError, via callback or as a throw on the next push), and
// WsTransport runs a partial-frame stall timer — reported through
// notePartialFramePending() — that pongs cannot reset. Fully offline:
// in-process reassembler + a loopback WebSocket server that sends one
// partial frame and then nothing but pongs.

import assert from 'node:assert/strict'
import test from 'node:test'

import { WebSocketServer } from 'ws'

import { FrameReassembler } from '../dist/esm/kernel/session/index.js'
import { WsTransport } from '../dist/esm/kernel/transport/index.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const frame = (payload) => {
	const out = new Uint8Array(3 + payload.length)
	out[0] = (payload.length >> 16) & 0xff
	out[1] = (payload.length >> 8) & 0xff
	out[2] = payload.length & 0xff
	out.set(payload, 3)
	return out
}

const waitFor = async (predicate, timeoutMs = 3000) => {
	const deadline = Date.now() + timeoutMs
	while (!predicate() && Date.now() < deadline) {
		await sleep(20)
	}

	return predicate()
}

// A loopback server whose behaviour is supplied per test; tracks its
// sockets and intervals so close() leaves nothing behind.
const startServer = async (onConnection) => {
	const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' })
	await new Promise((resolve) => wss.on('listening', resolve))
	const timers = new Set()
	const sockets = new Set()
	wss.on('connection', (socket) => {
		sockets.add(socket)
		socket.on('close', () => sockets.delete(socket))
		onConnection(socket, (timer) => timers.add(timer))
	})
	return {
		url: `ws://127.0.0.1:${wss.address().port}`,
		async close() {
			for (const timer of timers) {
				clearInterval(timer)
			}

			for (const socket of sockets) {
				socket.terminate()
			}

			await new Promise((resolve) => wss.close(resolve))
		}
	}
}

// ---- FrameReassembler: bounded reassembly -------------------------------------

test('HB-527 add.1: a partial frame expires with a fatal structured error and drops its bytes', async () => {
	const expired = []
	const reassembler = new FrameReassembler({
		partialFrameTimeoutMs: 120,
		onPartialFrameTimeout: (error) => expired.push(error)
	})
	try {
		const partial = frame(new Uint8Array(100).fill(7)).subarray(0, 13)
		assert.deepEqual(reassembler.push(partial), [])
		assert.equal(reassembler.bufferedBytes, 13)
		assert.equal(reassembler.partialTimeoutPending, true)
		assert.ok(await waitFor(() => expired.length === 1), 'the partial frame must expire within its budget')
		assert.equal(expired[0].name, 'SessionError')
		assert.equal(expired[0].code, 'session/frame-reassembly-timeout')
		assert.equal(expired[0].context?.fatal, true)
		assert.equal(reassembler.bufferedBytes, 0, 'the expired partial frame must be dropped')
		assert.equal(reassembler.partialTimeoutPending, false)
		// The stream is usable again from a clean state.
		const payload = new TextEncoder().encode('after expiry')
		const frames = reassembler.push(frame(payload))
		assert.equal(frames.length, 1)
		assert.deepEqual(frames[0], payload)
	} finally {
		reassembler.dispose()
	}
})

test('HB-527 add.1: without a callback the expiry surfaces as a structured throw on the next push', async () => {
	const reassembler = new FrameReassembler({ partialFrameTimeoutMs: 100 })
	try {
		reassembler.push(frame(new Uint8Array(64).fill(3)).subarray(0, 8))
		await sleep(300)
		assert.equal(reassembler.bufferedBytes, 0, 'expiry must drop the partial bytes even with no callback')
		const payload = new TextEncoder().encode('next frame')
		assert.throws(
			() => reassembler.push(frame(payload)),
			(err) => err.name === 'SessionError' && err.code === 'session/frame-reassembly-timeout' && err.context?.fatal === true
		)
		// The error is delivered once. HB-527 addendum 6:
		// the throwing push's bytes were absorbed, not
		// discarded — the following push returns that
		// frame without a re-push.
		const frames = reassembler.push(new Uint8Array(0))
		assert.equal(frames.length, 1)
		assert.deepEqual(frames[0], payload)
	} finally {
		reassembler.dispose()
	}
})

test('HB-527 add.1: drip-fed partial chunks do not extend the reassembly deadline', async () => {
	const expired = []
	const reassembler = new FrameReassembler({
		partialFrameTimeoutMs: 300,
		onPartialFrameTimeout: (error) => expired.push(error)
	})
	try {
		const bytes = frame(new Uint8Array(1000).fill(9))
		const startedAt = Date.now()
		reassembler.push(bytes.subarray(0, 100))
		await sleep(180)
		reassembler.push(bytes.subarray(100, 200))
		assert.ok(await waitFor(() => expired.length === 1, 2000), 'the partial frame must still expire')
		const elapsed = Date.now() - startedAt
		// Anchored at the first chunk the deadline fires at ~300ms; a
		// deadline re-armed by the second chunk would fire at ~480ms.
		assert.ok(elapsed < 430, `deadline must be anchored at the first partial byte, fired after ${elapsed}ms`)
	} finally {
		reassembler.dispose()
	}
})

test('HB-527 add.1: a frame that completes inside the budget never expires (control)', async () => {
	const expired = []
	const reassembler = new FrameReassembler({
		partialFrameTimeoutMs: 120,
		onPartialFrameTimeout: (error) => expired.push(error)
	})
	try {
		const payload = new TextEncoder().encode('complete frame')
		const bytes = frame(payload)
		assert.deepEqual(reassembler.push(bytes.subarray(0, 5)), [])
		assert.equal(reassembler.partialTimeoutPending, true)
		const frames = reassembler.push(bytes.subarray(5))
		assert.equal(frames.length, 1)
		assert.deepEqual(frames[0], payload)
		assert.equal(reassembler.partialTimeoutPending, false, 'a completed frame must disarm the deadline')
		await sleep(300)
		assert.equal(expired.length, 0)
	} finally {
		reassembler.dispose()
	}
})

// ---- WsTransport + reassembler: pong traffic cannot mask the stall ------------

test('HB-527 add.1: a partial frame plus periodic pongs closes the session within the bound', async () => {
	const partial = frame(new Uint8Array(100).fill(5)).subarray(0, 13)
	const rig = await startServer((socket, track) => {
		socket.send(partial)
		// Pong-only liveness from here on: exactly the traffic that
		// used to keep the watchdog's activity timestamp fresh forever.
		track(setInterval(() => socket.pong(), 40))
	})
	const transport = new WsTransport({ url: rig.url, keepAliveMs: 50, partialFrameTimeoutMs: 200 })
	// The reassembler's own deadline is disabled here so this test
	// exercises the transport stall timer in isolation; the harness
	// wiring mirrors the session layer (push, then report pending).
	const reassembler = new FrameReassembler({ partialFrameTimeoutMs: 0 })
	const errors = []
	const closes = []
	transport.onData((data) => {
		reassembler.push(data)
		transport.notePartialFramePending(reassembler.bufferedBytes > 0)
	})
	transport.onError((error) => errors.push(error))
	transport.onClose((info) => closes.push(info))
	try {
		const startedAt = Date.now()
		await transport.connect()
		assert.ok(await waitFor(() => closes.length === 1), 'the stalled session must be closed within the bound')
		const elapsed = Date.now() - startedAt
		assert.ok(elapsed < 2500, `session must close near the 200ms stall budget, took ${elapsed}ms`)
		assert.equal(closes[0].unexpected, true)
		assert.equal(transport.state, 'closed')
		assert.ok(
			errors.some((error) => error.code === 'transport/partial-frame-timeout'),
			`a structured partial-frame-timeout error must be reported, saw ${errors.map((error) => error.code).join(', ')}`
		)
	} finally {
		transport.dispose()
		reassembler.dispose()
		await rig.close()
	}
})

test('HB-527 add.1: complete frames and pongs with no partial frame leave the session open (control)', async () => {
	const payload = new TextEncoder().encode('healthy frame')
	const rig = await startServer((socket, track) => {
		socket.send(frame(payload))
		track(setInterval(() => socket.pong(), 40))
	})
	const transport = new WsTransport({ url: rig.url, keepAliveMs: 50, partialFrameTimeoutMs: 150 })
	const reassembler = new FrameReassembler({ partialFrameTimeoutMs: 0 })
	const received = []
	const errors = []
	const closes = []
	transport.onData((data) => {
		received.push(...reassembler.push(data))
		transport.notePartialFramePending(reassembler.bufferedBytes > 0)
	})
	transport.onError((error) => errors.push(error))
	transport.onClose((info) => closes.push(info))
	try {
		await transport.connect()
		// Well past the stall budget: with no partial frame pending,
		// pong traffic is ordinary liveness and nothing may fire.
		await sleep(600)
		assert.equal(transport.state, 'open')
		assert.equal(received.length, 1)
		assert.deepEqual(received[0], payload)
		assert.equal(transport.partialFrameTimeoutPending, false)
		assert.equal(errors.length, 0)
		assert.equal(closes.length, 0)
	} finally {
		transport.dispose()
		reassembler.dispose()
		await rig.close()
	}
})

// ---- Timer ownership: nothing survives close/dispose --------------------------

test('HB-527 add.1: dispose() and reset() clear the reassembler deadline timer', async () => {
	const expired = []
	const disposed = new FrameReassembler({
		partialFrameTimeoutMs: 80,
		onPartialFrameTimeout: (error) => expired.push(error)
	})
	disposed.push(frame(new Uint8Array(50).fill(1)).subarray(0, 10))
	assert.equal(disposed.partialTimeoutPending, true)
	disposed.dispose()
	assert.equal(disposed.partialTimeoutPending, false)

	const reset = new FrameReassembler({
		partialFrameTimeoutMs: 80,
		onPartialFrameTimeout: (error) => expired.push(error)
	})
	reset.push(frame(new Uint8Array(50).fill(2)).subarray(0, 10))
	assert.equal(reset.partialTimeoutPending, true)
	reset.reset()
	assert.equal(reset.partialTimeoutPending, false)
	reset.dispose()

	await sleep(250)
	assert.equal(expired.length, 0, 'no expiry may fire after dispose/reset cleared the timer')
})

test('HB-527 add.1: dispose() clears the transport stall timer', async () => {
	const rig = await startServer(() => {})
	const transport = new WsTransport({ url: rig.url, keepAliveMs: 50, partialFrameTimeoutMs: 100 })
	const errors = []
	transport.onError((error) => errors.push(error))
	try {
		await transport.connect()
		transport.notePartialFramePending(true)
		assert.equal(transport.partialFrameTimeoutPending, true)
		transport.dispose()
		assert.equal(transport.partialFrameTimeoutPending, false)
		assert.equal(transport.handlerCount, 0)
		assert.equal(transport.state, 'closed')
		await sleep(300)
		assert.equal(errors.length, 0, 'the stall timer must not fire after dispose')
	} finally {
		transport.dispose()
		await rig.close()
	}
})
