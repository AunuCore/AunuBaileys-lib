// fix1538 — HB-527 addendum 8: the frame-progress
// tracker mirrored the reassembler's frame cap but not
// its per-push frame bound, so one 16 MiB message
// tiled with 4-byte frames burned ~4M completion steps
// in a single synchronous scan before the reassembler's
// own bound could cut the stream. The tracker now
// stops judging a stream past 1024 headers per message.

import assert from 'node:assert/strict'
import test from 'node:test'
import { WebSocketServer } from 'ws'

import { WsTransport } from '../dist/esm/kernel/transport/index.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test('a tiled message cannot burn unbounded tracker work in one scan', async () => {
	const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' })
	await new Promise((resolve) => wss.once('listening', resolve))
	const port = wss.address().port
	const serverSocket = new Promise((resolve) => wss.once('connection', resolve))
	const transport = new WsTransport({ url: `ws://127.0.0.1:${port}` })
	let received = 0
	transport.onData((chunk) => {
		received += chunk.length
	})
	try {
		await transport.connect()
		const socket = await serverSocket
		// 8 MiB tiled with 4-byte frames (3-byte header
		// declaring 1 body byte + 1 body byte): 2M frame
		// completions for an unbounded tracker.
		const tile = Buffer.from([0, 0, 1, 0x41])
		const tiled = Buffer.concat(Array.from({ length: 2 * 1024 * 1024 }, () => tile))
		let maxLag = 0
		let lastTick = Date.now()
		const lagTimer = setInterval(() => {
			const now = Date.now()
			maxLag = Math.max(maxLag, now - lastTick - 5)
			lastTick = now
		}, 5)
		socket.send(tiled)
		const deadline = Date.now() + 10000
		while (received < tiled.length && Date.now() < deadline) {
			await sleep(10)
		}

		clearInterval(lagTimer)
		assert.equal(received, tiled.length, 'the bytes still reach the layer above')
		assert.equal(maxLag < 150, true, `event-loop lag stayed bounded (maxLag=${maxLag}ms)`)
	} finally {
		transport.dispose()
		await new Promise((resolve) => wss.close(resolve))
	}
})
