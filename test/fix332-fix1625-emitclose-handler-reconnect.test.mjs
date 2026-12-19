// fix332-fix1625 — batch 3.0.32 item 57 (HB-930 addendum 4,
// run-3073): emitClose ran the close handlers and then
// unconditionally scheduled the reconnect timer — a handler
// that reconnected synchronously was charged a second,
// timer-scheduled attempt (the next delay priced one level
// high, and the armed timer later fired connect() at an open
// socket). emitClose now compares the connect generation
// across the handler loop and skips the schedule when a
// handler already started the next attempt.

import assert from 'node:assert/strict'
import test, { after } from 'node:test'

import { WebSocketServer } from 'ws'

import { WsTransport } from '../dist/esm/kernel/transport/index.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const keepalive = setInterval(() => {}, 1000)
after(() => clearInterval(keepalive))

const waitFor = async (condition, timeoutMs = 4000) => {
	const deadline = Date.now() + timeoutMs
	while (Date.now() < deadline) {
		if (condition()) {
			return
		}

		await sleep(5)
	}

	throw new Error('waitFor timed out')
}

const startWsServer = async () => {
	const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' })
	await new Promise((resolve) => wss.on('listening', resolve))
	const sockets = []
	wss.on('connection', (socket) => sockets.push(socket))
	return {
		url: `ws://127.0.0.1:${wss.address().port}`,
		sockets,
		async close() {
			for (const client of wss.clients) {
				client.terminate()
			}

			await new Promise((resolve) => wss.close(resolve))
		}
	}
}

test('fix1625: a handler reconnect is not charged a timer attempt on top', async () => {
	const rig = await startWsServer()
	const transport = new WsTransport({ url: rig.url, reconnect: { baseMs: 400, factor: 2, maxMs: 30_000 } })
	try {
		let handlerReconnects = 0
		transport.onClose((info) => {
			if (info.unexpected) {
				handlerReconnects += 1
				void transport.connect().catch(() => {})
			}
		})
		await transport.connect()
		await waitFor(() => rig.sockets.length >= 1)
		rig.sockets[0].terminate()
		await waitFor(() => handlerReconnects >= 1 && transport.state === 'open')
		assert.equal(transport.nextReconnectDelay(), 400, 'the handler attempt is not priced a level high by a phantom timer attempt')
	} finally {
		transport.dispose()
		await rig.close()
	}
})

test('fix1625: without a handler reconnect the timer still schedules at the base delay', async () => {
	const rig = await startWsServer()
	const transport = new WsTransport({ url: rig.url, reconnect: { baseMs: 400, factor: 2, maxMs: 30_000 } })
	try {
		await transport.connect()
		await waitFor(() => rig.sockets.length >= 1)
		rig.sockets[0].terminate()
		await waitFor(() => transport.state === 'open' && rig.sockets.length >= 2)
		assert.equal(transport.nextReconnectDelay(), 800, 'the timer attempt was spent exactly once')
	} finally {
		transport.dispose()
		await rig.close()
	}
})
