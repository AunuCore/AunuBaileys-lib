// fix329-ws-transport-close-coalesce.test.mjs —
// batch 3.0.29 item 54 (HB-813 addendum 6, fix1321):
// concurrent WsTransport.close() calls each registered a
// 'close' listener and a force timer on the same socket —
// twenty concurrent calls tripped
// MaxListenersExceededWarning against the transport
// contract's idempotent close. Concurrent closes of one
// socket now share one in-flight close.
// Fully offline; loopback WebSocket server only.

import assert from 'node:assert/strict'
import test from 'node:test'

import { WebSocketServer } from 'ws'

import { WsTransport } from '../dist/esm/kernel/transport/ws-transport.js'

test('fix1321: twenty concurrent closes register one close listener and all resolve', async () => {
	const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
	await new Promise((resolve) => server.on('listening', resolve))
	const port = server.address().port
	let serverCloses = 0
	server.on('connection', (ws) => {
		ws.on('close', () => {
			serverCloses += 1
		})
	})
	const transport = new WsTransport({ url: `ws://127.0.0.1:${port}` })
	try {
		await transport.connect()
		const socket = transport.socket
		assert.ok(socket !== undefined, 'the transport holds its socket')
		const baseline = socket.listenerCount('close')
		const closes = Array.from({ length: 20 }, () => transport.close())
		const during = socket.listenerCount('close')
		assert.ok(during <= baseline + 1, `concurrent closes must share one listener (baseline=${baseline}, during=${during})`)
		await Promise.all(closes)
		assert.equal(serverCloses, 1, 'the server sees exactly one close')
		// A close after settlement stays idempotent.
		await transport.close()
	} finally {
		transport.dispose()
		await new Promise((resolve) => server.close(resolve))
	}
})
