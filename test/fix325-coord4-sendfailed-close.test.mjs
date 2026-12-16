// fix325-coord4-sendfailed-close.test.mjs — batch 3.0.25
// COORD4 item 295 (HB-1058 addendum 1).
//
// The send callbacks emitted transport/send-failed with
// no closeExpected gate: a host-ordered close() erroring
// the queued writes reported a peer-failure verdict for
// the host's own shutdown. The rejection stands; only
// the onError emission is gated.
//
// Determinism note: loopback kernel buffers on fast CI
// runners absorb a single 15 MiB write before close()
// errors it, so the tracked send resolves instead of
// rejecting. The tests therefore fill the pipe chunk by
// chunk until one tracked write stays pending (buffers
// full, peer paused), and use that write as the probe.

import assert from 'node:assert/strict'
import test, { after } from 'node:test'

import { WebSocketServer } from 'ws'

import { WsTransport } from '../dist/esm/kernel/transport/index.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// Poll until the predicate holds or the deadline passes; fixed
// sleeps race the write-error path on loaded runners.
const waitFor = async (predicate, timeoutMs = 5000) => {
	const deadline = Date.now() + timeoutMs
	while (Date.now() < deadline) {
		if (predicate()) {
			return true
		}

		await sleep(25)
	}

	return predicate()
}

const keepalive = setInterval(() => {}, 1000)
after(() => clearInterval(keepalive))

const startBlackhole = async () => {
	const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' })
	await new Promise((resolve) => wss.on('listening', resolve))
	wss.on('connection', (socket) => {
		socket._socket.pause()
	})
	return wss
}

const stopBlackhole = async (wss) => {
	for (const client of wss.clients) {
		client.terminate()
	}

	await new Promise((resolve) => wss.close(resolve))
}

// Fill until TWO consecutive chunks stay pending: the
// first pending chunk can still trickle out as the peer's
// receive buffer autotunes, but a second chunk queued
// behind it (12 MiB in the ws sender, under the 16 MiB
// cap) cannot drain through close()'s 2 s force window.
// The second chunk is the probe. Returns its
// rejection-as-value promise.
const queueProbe = async (transport) => {
	await transport.connect()
	const sendChunk = (bytes) => {
		const tracked = transport.sendTracked(new Uint8Array(bytes).fill(7))
		return {
			tracked,
			outcome: Promise.race([
				tracked.then(
					() => 'resolved',
					() => 'rejected'
				),
				sleep(2000).then(() => 'pending')
			])
		}
	}

	for (let chunk = 0; chunk < 30; chunk++) {
		const first = sendChunk(8 * 1024 * 1024)
		const firstOutcome = await first.outcome
		assert.notEqual(firstOutcome, 'rejected', 'filler chunks flush or stay pending, never reject early')
		if (firstOutcome !== 'pending') {
			continue
		}

		const second = sendChunk(4 * 1024 * 1024)
		const secondOutcome = await Promise.race([
			second.tracked.then(
				() => 'resolved',
				() => 'rejected'
			),
			sleep(1000).then(() => 'pending')
		])
		assert.notEqual(secondOutcome, 'rejected', 'filler chunks flush or stay pending, never reject early')
		if (secondOutcome === 'pending') {
			// Wrapped: returning the promise itself from this
			// async helper would make `await queueProbe(...)`
			// adopt it and deadlock against the close below.
			return {
				rejection: second.tracked.then(
					() => undefined,
					(err) => err
				)
			}
		}
	}

	assert.fail('the pipe never filled: 240 MiB absorbed without a pending write')
}

test('item 295 / HB-1058 add. 1: a host-ordered close emits no send-failed for its queued writes', async () => {
	const wss = await startBlackhole()
	const transport = new WsTransport({ url: `ws://127.0.0.1:${wss.address().port}` })
	const errors = []
	transport.onError((err) => errors.push(err))
	try {
		const { rejection } = await queueProbe(transport)
		await transport.close()
		const err = await rejection
		assert.ok(err, 'the tracked send still rejects — only the emission is gated')
		await sleep(300)
		assert.equal(
			errors.filter((entry) => entry.code === 'transport/send-failed').length,
			0,
			'no peer-failure verdict for a shutdown the host ordered'
		)
	} finally {
		transport.dispose()
		await stopBlackhole(wss)
	}
})

test('item 295 control: an unexpected peer death still emits send-failed', async () => {
	const wss = await startBlackhole()
	const transport = new WsTransport({ url: `ws://127.0.0.1:${wss.address().port}` })
	const errors = []
	transport.onError((err) => errors.push(err))
	try {
		const { rejection } = await queueProbe(transport)
		for (const client of wss.clients) {
			client.terminate()
		}

		const err = await rejection
		assert.ok(err, 'the tracked send rejects on peer death')
		const emitted = await waitFor(() =>
			errors.some((entry) => entry.code === 'transport/send-failed')
		)
		assert.ok(emitted, 'a genuine write failure still reaches onError')
	} finally {
		transport.dispose()
		await stopBlackhole(wss)
	}
})
