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

// Send 8 MiB chunks until one stays pending across a long
// window: a chunk that is merely slow to flush completes
// well inside 2 s on loopback, so a chunk still pending
// after 2 s means the kernel buffers are full and the
// paused peer cannot drain them — genuinely queued, and
// it stays queued through close()'s 2 s force window too.
// Returns its rejection-as-value promise.
const queueProbe = async (transport) => {
	await transport.connect()
	for (let chunk = 0; chunk < 30; chunk++) {
		const tracked = transport.sendTracked(new Uint8Array(8 * 1024 * 1024).fill(7))
		const outcome = await Promise.race([
			tracked.then(
				() => 'resolved',
				() => 'rejected'
			),
			sleep(2000).then(() => 'pending')
		])
		if (outcome === 'pending') {
			// Wrapped: returning the promise itself from this
			// async helper would make `await queueProbe(...)`
			// adopt it and deadlock against the close below.
			return {
				rejection: tracked.then(
					() => undefined,
					(err) => err
				)
			}
		}

		assert.equal(outcome, 'resolved', 'filler chunks flush or stay pending, never reject early')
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
