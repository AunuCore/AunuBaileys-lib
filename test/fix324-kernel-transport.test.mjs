// fix324-kernel-transport.test.mjs — Batch 3.0.24
// regression tests (group K, kernel/transport):
// - Item 50 (HB-1058): a deliberate close() during
//   connecting emitted transport/connect-failed to onError
//   subscribers — indistinguishable from a peer failure.
//   The error channel now stays silent for an expected
//   terminal close; the connect() rejection and the
//   unexpected=false close still report it.
// - Item 82 (HB-994 add. 1): a synchronous reconnect from
//   an onError handler superseded the failed socket before
//   its 'close' event, and the identity guard swallowed
//   that attempt's close notification. The deferred close
//   now emits exactly once with the verdict fail()
//   captured.
// - Item 16 slice (HB-1004 add. 248): send/sendTracked ran
//   `instanceof` raw — a revoked view threw a bare
//   TypeError, synchronously out of sendTracked, breaking
//   its Promise contract. The gate is guarded.
// Offline loopback rigs only.

import assert from 'node:assert/strict'
import { createServer } from 'node:net'
import test, { after } from 'node:test'

import { WebSocketServer } from 'ws'

import { WsTransport } from '../dist/esm/kernel/transport/index.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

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

const keepalive = setInterval(() => {}, 1000)
after(() => clearInterval(keepalive))

const startWsServer = async (options = {}) => {
	const wss = new WebSocketServer({ port: 0, host: '127.0.0.1', ...options })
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

// A TCP peer that accepts and then says nothing: the ws
// handshake never completes, so the attempt stays
// 'connecting' until the host acts.
const startBlackhole = async () => {
	const sockets = []
	const server = createServer((socket) => {
		sockets.push(socket)
		socket.on('error', () => {})
	})
	await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
	return {
		url: `ws://127.0.0.1:${server.address().port}`,
		sockets,
		async close() {
			for (const socket of sockets) {
				socket.destroy()
			}

			await new Promise((resolve) => server.close(resolve))
		}
	}
}

const revokedValue = (target) => {
	const { proxy, revoke } = Proxy.revocable(target, {})
	revoke()
	return proxy
}

// ---- Item 50: HB-1058 ---------------------------------------------------------

test('HB-1058: a deliberate close() during connecting emits no onError', async () => {
	const rig = await startBlackhole()
	try {
		const transport = new WsTransport({ url: rig.url, connectTimeoutMs: 5000 })
		const errors = []
		const closes = []
		transport.onError((err) => errors.push(err.code))
		transport.onClose((info) => closes.push(info.unexpected))
		const attempt = transport.connect().catch((err) => err)
		await waitFor(() => rig.sockets.length === 1)
		await transport.close()
		const rejection = await attempt
		assert.equal(rejection.code, 'transport/connect-failed')
		assert.deepEqual(errors, [])
		assert.deepEqual(closes, [false])
		assert.equal(transport.state, 'closed')
		transport.dispose()
	} finally {
		await rig.close()
	}
})

test('HB-1058 control: a peer drop during connecting still emits onError', async () => {
	const rig = await startBlackhole()
	try {
		const transport = new WsTransport({ url: rig.url, connectTimeoutMs: 5000 })
		const errors = []
		const closes = []
		transport.onError((err) => errors.push(err.code))
		transport.onClose((info) => closes.push(info.unexpected))
		const attempt = transport.connect().catch((err) => err)
		await waitFor(() => rig.sockets.length === 1)
		rig.sockets[0].destroy()
		const rejection = await attempt
		assert.equal(rejection.code, 'transport/connect-failed')
		assert.deepEqual(errors, ['transport/connect-failed'])
		await waitFor(() => closes.length === 1)
		assert.deepEqual(closes, [true])
		transport.dispose()
	} finally {
		await rig.close()
	}
})

test('HB-1058 control: a normal close of an open transport emits no onError', async () => {
	const rig = await startWsServer()
	try {
		const transport = new WsTransport({ url: rig.url })
		const errors = []
		const closes = []
		transport.onError((err) => errors.push(err.code))
		transport.onClose((info) => closes.push(info.unexpected))
		await transport.connect()
		await transport.close()
		assert.deepEqual(errors, [])
		assert.deepEqual(closes, [false])
		transport.dispose()
	} finally {
		await rig.close()
	}
})

// ---- Item 82: HB-994 add. 1 ----------------------------------------------------

test('HB-994 add. 1: a synchronous reconnect from onError does not swallow the failed attempt close', async () => {
	let handshakes = 0
	const rig = await startWsServer({
		verifyClient: (_info, callback) => {
			handshakes += 1
			if (handshakes === 1) {
				callback(false, 500)
			} else {
				callback(true)
			}
		}
	})
	try {
		const transport = new WsTransport({ url: rig.url })
		const errors = []
		const closes = []
		let replacement
		transport.onError((err) => {
			errors.push(err.code)
			if (!replacement) {
				replacement = transport.connect().catch((err2) => err2)
			}
		})
		transport.onClose((info) => closes.push(info.unexpected))
		const first = await transport.connect().catch((err) => err)
		assert.equal(first.code, 'transport/connect-failed')
		const second = await replacement
		assert.equal(second, undefined)
		assert.equal(transport.state, 'open')
		// The failed attempt's close notification arrives
		// deferred, exactly once, marked unexpected.
		await waitFor(() => closes.length === 1)
		assert.deepEqual(errors, ['transport/connect-failed'])
		assert.deepEqual(closes, [true])
		await transport.close()
		assert.deepEqual(closes, [true, false])
		transport.dispose()
	} finally {
		await rig.close()
	}
})

test('HB-994 add. 1 control: without a synchronous reconnect the failed attempt closes once', async () => {
	const rig = await startBlackhole()
	try {
		const transport = new WsTransport({ url: rig.url, connectTimeoutMs: 5000 })
		const closes = []
		transport.onClose((info) => closes.push(info.unexpected))
		const attempt = transport.connect().catch((err) => err)
		await waitFor(() => rig.sockets.length === 1)
		rig.sockets[0].destroy()
		await attempt
		await waitFor(() => closes.length === 1)
		await sleep(50)
		assert.deepEqual(closes, [true])
		transport.dispose()
	} finally {
		await rig.close()
	}
})

// ---- Item 16 slice: HB-1004 add. 248 (send gates) ------------------------------

test('HB-1004 add. 248: sendTracked refuses a revoked view with a rejection, not a synchronous throw', async () => {
	const rig = await startWsServer()
	try {
		const transport = new WsTransport({ url: rig.url })
		await transport.connect()
		const revoked = revokedValue(new Uint8Array(4))
		const tracked = transport.sendTracked(revoked)
		assert.ok(tracked instanceof Promise, 'sendTracked must return a promise, not throw synchronously')
		await assert.rejects(tracked, (err) => err.code === 'transport/bad-data')
		assert.throws(
			() => transport.send(revoked),
			(err) => err.code === 'transport/bad-data'
		)
		await transport.sendTracked(new Uint8Array([1]))
		await transport.close()
		transport.dispose()
	} finally {
		await rig.close()
	}
})
