// Regression tests for the transport lifecycle fixes:
//
// HB-571 — close() resolving through its 2000ms force timer (peer never
// answers the close handshake) left the old socket registered, so the old
// socket's late 'close' event ran against the NEXT connection: the new
// connection reported state 'open' while its socket reference was gone
// (send() threw transport/not-open forever), and dispose() could no
// longer terminate the live replacement socket.
//
// HB-572 — a synchronous throw from the socket constructor (malformed
// URL) rejected connect() with a structured error but bypassed the close
// path entirely: onClose subscribers were never notified and the
// configured reconnect policy never engaged, unlike every other connect
// failure class.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import http from 'node:http'
import test from 'node:test'

import { WsTransport } from '../dist/esm/kernel/transport/index.js'

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// A server that completes the WebSocket upgrade by hand and then ignores
// every frame — including close frames — while holding TCP open, so the
// client's close() can only resolve through its force timer.
const startBlackholeServer = async () => {
	const held = new Set()
	const server = http.createServer()
	server.on('upgrade', (req, socket) => {
		const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + WS_GUID).digest('base64')
		socket.write(
			'HTTP/1.1 101 Switching Protocols\r\n' +
				'Upgrade: websocket\r\nConnection: Upgrade\r\n' +
				`Sec-WebSocket-Accept: ${accept}\r\n\r\n`
		)
		held.add(socket)
		socket.resume()
		socket.on('close', () => held.delete(socket))
		socket.on('error', () => {})
	})
	await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
	return {
		url: `ws://127.0.0.1:${server.address().port}`,
		async close() {
			for (const socket of held) {
				socket.destroy()
			}

			await new Promise((resolve) => server.close(resolve))
		}
	}
}

const tcpHandleCount = () =>
	process
		._getActiveHandles()
		.filter((handle) => handle && handle.constructor && handle.constructor.name === 'Socket' && handle.remotePort !== undefined)
		.length

test('HB-571: force-timed-out close() does not poison the next connection', async () => {
	const rig = await startBlackholeServer()
	try {
		const transport = new WsTransport({ url: rig.url })
		let closesAfterReconnect = 0
		let reconnectStarted = false
		transport.onClose(() => {
			if (reconnectStarted) {
				closesAfterReconnect++
			}
		})
		await transport.connect()
		assert.equal(transport.state, 'open')
		const startedAt = Date.now()
		await transport.close()
		const closeMs = Date.now() - startedAt
		assert.ok(closeMs >= 1500, `close() must resolve via the force timer against a blackhole peer, took ${closeMs}ms`)
		reconnectStarted = true
		await transport.connect()
		assert.equal(transport.state, 'open')
		assert.doesNotThrow(() => transport.send(new Uint8Array([1, 2, 3])))
		await sleep(500)
		assert.equal(transport.state, 'open')
		assert.doesNotThrow(() => transport.send(new Uint8Array([4, 5])))
		assert.equal(closesAfterReconnect, 0)
		transport.dispose()
	} finally {
		await rig.close()
	}
})

test('HB-571: dispose() after a force-close race terminates the replacement socket', async () => {
	const rig = await startBlackholeServer()
	try {
		const transport = new WsTransport({ url: rig.url })
		await transport.connect()
		await transport.close() // force path (~2000ms)
		await transport.connect()
		assert.equal(transport.state, 'open')
		await sleep(300)
		const beforeDispose = tcpHandleCount()
		transport.dispose()
		assert.equal(transport.handlerCount, 0)
		let afterDispose = beforeDispose
		for (let i = 0; i < 30 && afterDispose >= beforeDispose; i++) {
			await sleep(50)
			afterDispose = tcpHandleCount()
		}

		assert.ok(
			afterDispose < beforeDispose,
			`dispose() must terminate the live socket: TCP handles ${beforeDispose} -> ${afterDispose}`
		)
	} finally {
		await rig.close()
	}
})

test('HB-982 add. 86: an unparseable url is a permanent construction refusal, never a reconnect loop', () => {
	// Supersedes the HB-572 trigger: a url that can never parse
	// used to pass construction, throw inside the socket
	// constructor at connect as a transient connect-failed, and
	// engage the reconnect policy without bound. It is refused
	// at construction as bad-options instead; the HB-572 path
	// below still covers socket failures at connect.
	assert.throws(
		() => new WsTransport({ url: '::not-a-valid-url::' }),
		(err) => err.name === 'TransportError' && err.code === 'transport/bad-options'
	)
})

test('HB-572: constructor failure notifies onClose as unexpected', async () => {
	const transport = new WsTransport({ url: 'ws://127.0.0.1:1' })
	const closes = []
	transport.onClose((info) => closes.push(info))
	await assert.rejects(
		() => transport.connect(),
		(err) => err.name === 'TransportError' && err.code === 'transport/connect-failed'
	)
	assert.equal(transport.state, 'closed')
	assert.equal(closes.length, 1)
	assert.equal(closes[0].unexpected, true)
	transport.dispose()
})

test('HB-572: constructor failure engages the reconnect policy like other connect failures', async () => {
	const transport = new WsTransport({
		url: 'ws://127.0.0.1:1',
		reconnect: { baseMs: 40, factor: 1, maxMs: 40 }
	})
	let errors = 0
	let closes = 0
	let lastClose
	transport.onError(() => errors++)
	transport.onClose((info) => {
		closes++
		lastClose = info
	})
	await assert.rejects(
		() => transport.connect(),
		(err) => err.name === 'TransportError' && err.code === 'transport/connect-failed'
	)
	await sleep(350)
	assert.ok(errors >= 2, `reconnect retries must keep failing through onError, saw ${errors}`)
	assert.ok(closes >= 2, `every failed attempt must notify onClose, saw ${closes}`)
	assert.equal(lastClose.unexpected, true)
	transport.dispose()
})
