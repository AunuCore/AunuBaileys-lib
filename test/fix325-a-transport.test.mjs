// fix325-a-transport.test.mjs — batch 3.0.25 group A items
// 98, 127 (unit face), and the transport face of item 97
// (HB-982 addendum 131, HB-1023 addendum 1, HB-729 addendum
// 23).
//
// A peer that stops reading must not grow the send buffer
// without bound; zero-length frame headers earn no liveness
// and a run of them is broken framing; typo'd transport
// option keys refuse instead of dropping silently.

import assert from 'node:assert/strict'
import test, { after } from 'node:test'

import { WebSocketServer } from 'ws'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { FrameReassembler, frameMessage } from '../dist/esm/kernel/session/index.js'
import { ReconnectTimer, WsTransport, backoffDelay } from '../dist/esm/kernel/transport/index.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const keepalive = setInterval(() => {}, 1000)
after(() => clearInterval(keepalive))

const isCode = (code) => (err) => err instanceof KernelError && err.code === code

test('item 98 / HB-982 add. 131: a peer that stops reading hits the send-buffer cap structured', async () => {
	const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' })
	await new Promise((resolve) => wss.on('listening', resolve))
	const port = wss.address().port
	wss.on('connection', (socket) => {
		// Blackhole peer: accept, then stop reading.
		socket._socket.pause()
	})

	const transport = new WsTransport({ url: `ws://127.0.0.1:${port}` })
	const closes = []
	transport.onClose((info) => closes.push(info))
	try {
		await transport.connect()
		const chunk = new Uint8Array(64 * 1024).fill(7)
		let full = 0
		let settled = 0
		const pending = []
		for (let i = 0; i < 600; i += 1) {
			pending.push(
				transport.sendTracked(chunk).then(
					() => {
						settled += 1
					},
					(err) => {
						settled += 1
						if (err?.code === 'transport/send-buffer-full') {
							full += 1
						}
					}
				)
			)
		}

		const deadline = Date.now() + 15000
		while (full === 0 && Date.now() < deadline) {
			await sleep(25)
		}

		assert.ok(full >= 1, 'at least one tracked send refuses with send-buffer-full instead of queueing forever')
		await Promise.race([Promise.allSettled(pending), sleep(5000)])
		assert.ok(closes.length >= 1, 'the capped transport failure-closes')
	} finally {
		transport.dispose()
		for (const client of wss.clients) {
			client.terminate()
		}

		await new Promise((resolve) => wss.close(resolve))
	}
})

test('item 98 control: a reading peer settles every tracked send', async () => {
	const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' })
	await new Promise((resolve) => wss.on('listening', resolve))
	const port = wss.address().port
	wss.on('connection', (socket) => {
		socket.on('message', () => {})
	})

	const transport = new WsTransport({ url: `ws://127.0.0.1:${port}` })
	try {
		await transport.connect()
		const chunk = new Uint8Array(64 * 1024).fill(7)
		await Promise.all(Array.from({ length: 50 }, () => transport.sendTracked(chunk)))
	} finally {
		transport.dispose()
		for (const client of wss.clients) {
			client.terminate()
		}

		await new Promise((resolve) => wss.close(resolve))
	}
})

test('item 127 (unit) / HB-1023 add. 1: a run of zero-length headers is broken framing, a frame re-arms the bound', () => {
	const reassembler = new FrameReassembler()
	const zero = new Uint8Array([0, 0, 0])
	for (let i = 0; i < 8; i += 1) {
		assert.deepEqual(reassembler.push(zero), [])
	}

	assert.equal(reassembler.bufferedBytes, 0)
	assert.equal(reassembler.partialTimeoutPending, false)
	assert.throws(() => reassembler.push(zero), isCode('session/bad-frame'))

	// Item 258 / HB-1023 add. 2: the refusal reports the
	// count that tripped the bound, not the reset counter.
	const counted = new FrameReassembler()
	for (let i = 0; i < 8; i += 1) {
		counted.push(zero)
	}

	assert.throws(
		() => counted.push(zero),
		(err) => err.code === 'session/bad-frame' && /carried 9 consecutive/.test(err.message) && err.context?.zeroHeaders === 9
	)

	// A complete frame resets the run.
	const other = new FrameReassembler()
	for (let i = 0; i < 8; i += 1) {
		other.push(zero)
	}

	const frames = other.push(frameMessage(new TextEncoder().encode('alive')))
	assert.equal(frames.length, 1)
	for (let i = 0; i < 8; i += 1) {
		assert.deepEqual(other.push(zero), [])
	}
})

test('item 97 (transport face) / HB-729 add. 23: typo\'d transport keys refuse structured', () => {
	assert.throws(() => new WsTransport({ url: 'ws://127.0.0.1:1', keepAliveMS: 1000 }), isCode('transport/bad-options'))
	assert.throws(() => new WsTransport({ url: 'ws://127.0.0.1:1', reconnect: { baseMS: 60000 } }), isCode('transport/bad-options'))
	assert.throws(() => backoffDelay(0, { baseMS: 60000 }), isCode('transport/bad-options'))
	assert.throws(() => new ReconnectTimer({ maxMS: 5 }, () => {}), isCode('transport/bad-options'))

	// Controls: spelled keys work.
	assert.equal(backoffDelay(0, { baseMs: 60000 }), 60000)
	const transport = new WsTransport({ url: 'ws://127.0.0.1:1', keepAliveMs: 1000, reconnect: { baseMs: 5 } })
	transport.dispose()
})
