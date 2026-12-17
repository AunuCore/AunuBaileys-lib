// fix327-c7-transport-tracker.test.mjs — batch 3.0.27
// cluster C7 item 52 (HB-1004 addendum 326).
//
// The WsTransport frame-progress tracker re-armed the
// partial-frame stall timer on EVERY completed frame
// (clearTimeout + setTimeout per frame): a burst of small
// frames churned one timer per frame. Completions now
// move a stored deadline; the single armed timer checks
// the deadline when it fires and re-arms only for the
// remainder, so a burst costs no per-frame timers while
// the stall verdict (and the anti-drip property) stands.

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { WebSocketServer } from 'ws'

import { WsTransport } from '../dist/esm/kernel/transport/index.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const waitFor = async (predicate, label, timeoutMs = 5000) => {
	const deadline = Date.now() + timeoutMs
	while (Date.now() < deadline) {
		if (predicate()) {
			return
		}

		await sleep(5)
	}

	throw new Error(`timed out waiting for ${label}`)
}

const startServer = async (onConnection) => {
	const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' })
	await new Promise((resolve) => wss.on('listening', resolve))
	const sockets = new Set()
	wss.on('connection', (socket) => {
		sockets.add(socket)
		socket.on('close', () => sockets.delete(socket))
		onConnection(socket)
	})
	return {
		url: `ws://127.0.0.1:${wss.address().port}`,
		async close() {
			for (const socket of sockets) {
				socket.terminate()
			}

			await new Promise((resolve) => wss.close(resolve))
		}
	}
}

const frame = (size) => {
	const bytes = Buffer.alloc(3 + size, 0x61)
	bytes[0] = (size >> 16) & 0xff
	bytes[1] = (size >> 8) & 0xff
	bytes[2] = size & 0xff
	return bytes
}

test('HB-1004 add.326: a frame burst does not churn one timer per frame', async () => {
	let serverSocket
	const server = await startServer((socket) => {
		serverSocket = socket
	})
	const transport = new WsTransport({ url: server.url, partialFrameTimeoutMs: 60_000 })
	const received = []
	transport.onData((data) => received.push(data.length))
	try {
		await transport.connect()
		// Arm the stall timer, then complete 2000 frames in
		// one burst, leaving a partial tail pending.
		transport.notePartialFramePending(true)
		const burst = Buffer.concat([...Array.from({ length: 2000 }, () => frame(4)), Buffer.from([0, 0])])
		const realSetTimeout = globalThis.setTimeout
		let timerCalls = 0
		globalThis.setTimeout = (...args) => {
			timerCalls += 1
			return realSetTimeout(...args)
		}
		try {
			serverSocket.send(burst)
			await waitFor(() => received.length > 0, 'the burst arrives')
			// Let the message handler finish its tracker walk.
			await sleep(20)
		} finally {
			globalThis.setTimeout = realSetTimeout
		}
		assert.ok(timerCalls <= 2, `2000 completions must not arm 2000 timers, saw ${timerCalls} setTimeout calls`)
	} finally {
		transport.dispose()
		await server.close()
	}
})

test('HB-1004 add.326: the stall verdict still fires after the last completion', async () => {
	let serverSocket
	const server = await startServer((socket) => {
		serverSocket = socket
	})
	const transport = new WsTransport({ url: server.url, partialFrameTimeoutMs: 150 })
	const errors = []
	transport.onError((error) => errors.push(error))
	try {
		await transport.connect()
		transport.notePartialFramePending(true)
		// Completions keep moving the deadline; the partial
		// tail then stalls and the verdict fires once.
		serverSocket.send(Buffer.concat([frame(4), frame(4), Buffer.from([0, 0])]))
		await sleep(80)
		serverSocket.send(Buffer.concat([frame(4), Buffer.from([0, 0])]))
		await waitFor(() => errors.length === 1, 'the stall verdict fires')
		assert.equal(errors[0].code, 'transport/partial-frame-timeout')
		await sleep(250)
		assert.equal(errors.length, 1, 'the verdict fires exactly once')
	} finally {
		transport.dispose()
		await server.close()
	}
})

test('HB-1004 add.326: drip-fed partial bytes earn no deadline extension', async () => {
	let serverSocket
	const server = await startServer((socket) => {
		serverSocket = socket
	})
	const transport = new WsTransport({ url: server.url, partialFrameTimeoutMs: 200 })
	const errors = []
	transport.onError((error) => errors.push(error))
	try {
		await transport.connect()
		transport.notePartialFramePending(true)
		const startedAt = Date.now()
		// Partial bytes only (an unfinished 100-byte frame):
		// no completion, so the original deadline stands.
		serverSocket.send(Buffer.from([0, 0, 100, 1, 2, 3]))
		await sleep(100)
		serverSocket.send(Buffer.from([4, 5, 6]))
		await waitFor(() => errors.length === 1, 'the stall verdict fires on the original deadline')
		assert.ok(Date.now() - startedAt < 450, 'drip-fed partials must not extend the deadline')
	} finally {
		transport.dispose()
		await server.close()
	}
})
