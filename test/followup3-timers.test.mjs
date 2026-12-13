// Follow-up 3 regression tests for timer clamping (HB-542): timer
// inputs above Node's 32-bit range overflow setTimeout/setInterval to
// ~1ms. Same rig as the run-1451 probe — a silent transport, a
// black-hole TCP server, and a real ws server. Fully offline.

import assert from 'node:assert/strict'
import net from 'node:net'
import { performance } from 'node:perf_hooks'
import test from 'node:test'
import { WebSocketServer } from 'ws'

import { createClient, transport as transportNs } from '../dist/esm/index.js'

const { WsTransport } = transportNs
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// A transport that opens instantly and never sends a server hello, so
// the client's handshake wait is governed purely by connectTimeoutMs.
const silentTransport = () => {
	let state = 'closed'
	const noop = () => () => {}
	return {
		get state() {
			return state
		},
		async connect() {
			state = 'open'
		},
		send() {},
		async close() {
			state = 'closed'
		},
		dispose() {
			state = 'closed'
		},
		onData: noop,
		onClose: noop,
		onError: noop
	}
}

// A TCP server that accepts connections and never answers the WebSocket
// upgrade, so the transport's connect timer is what fires.
const blackHole = () =>
	new Promise((resolve) => {
		const sockets = new Set()
		const server = net.createServer((sock) => {
			sockets.add(sock)
			sock.on('error', () => {})
			sock.on('close', () => sockets.delete(sock))
		})
		server.listen(0, '127.0.0.1', () => resolve({ server, sockets, port: server.address().port }))
	})

test('HB-542: client connectTimeoutMs=3e9 does not abort the handshake in ~11ms', async () => {
	const client = createClient({
		url: 'ws://127.0.0.1:1',
		transportFactory: () => silentTransport(),
		connectTimeoutMs: 3_000_000_000,
		reconnect: { enabled: false }
	})
	let settled = false
	const pending = client.connect().then(
		() => {
			settled = 'resolved'
		},
		() => {
			settled = 'rejected'
		}
	)
	// Pre-fix the 3e9 timeout overflows to 1ms and connect() rejects
	// after ~11ms; clamped to MAX_TIMER_MS it is still pending here.
	await sleep(500)
	assert.equal(settled, false, 'connect must still be pending after 500ms when the timeout is clamped')
	await client.end().catch(() => {})
	await Promise.race([pending, sleep(100)])
})

test('HB-542: client connectTimeoutMs=300 still aborts after ~300ms (control)', async () => {
	const client = createClient({
		url: 'ws://127.0.0.1:1',
		transportFactory: () => silentTransport(),
		connectTimeoutMs: 300,
		reconnect: { enabled: false }
	})
	const started = performance.now()
	await assert.rejects(() => client.connect())
	const elapsed = performance.now() - started
	assert.ok(elapsed >= 200 && elapsed < 2000, `expected a ~300ms abort, got ${elapsed.toFixed(1)}ms`)
	await client.end().catch(() => {})
})

test('HB-542: WsTransport connectTimeoutMs=3e9 does not abort the connect in ~12ms', async () => {
	const { server, sockets, port } = await blackHole()
	const t = new WsTransport({ url: `ws://127.0.0.1:${port}`, connectTimeoutMs: 3_000_000_000 })
	try {
		let settled = false
		const pending = t.connect().then(
			() => {
				settled = 'resolved'
			},
			() => {
				settled = 'rejected'
			}
		)
		await sleep(500)
		assert.equal(settled, false, 'connect must still be pending after 500ms when the timeout is clamped')
		await Promise.race([pending, sleep(100)])
	} finally {
		t.dispose()
		for (const sock of sockets) {
			sock.destroy()
		}

		server.close()
	}
})

test('HB-542: WsTransport keepAliveMs=3e9 sends no ping in 600ms (no ping storm)', async () => {
	let pings = 0
	const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' })
	await new Promise((resolve) => wss.on('listening', resolve))
	const port = wss.address().port
	wss.on('connection', (ws) => ws.on('ping', () => {
		pings += 1
	}))
	const t = new WsTransport({ url: `ws://127.0.0.1:${port}`, keepAliveMs: 3_000_000_000 })
	try {
		await t.connect()
		await sleep(600)
		// Pre-fix the 3e9 interval overflows to 1ms: ~533 pings in 600ms.
		// Clamped to MAX_TIMER_MS (~24 days) there is no ping at all.
		assert.equal(pings, 0, `expected no pings in 600ms, got ${pings}`)
	} finally {
		t.dispose()
		wss.close()
	}
})

test('HB-542: WsTransport keepAliveMs=100 still pings several times in 600ms (control)', async () => {
	let pings = 0
	const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' })
	await new Promise((resolve) => wss.on('listening', resolve))
	const port = wss.address().port
	wss.on('connection', (ws) => ws.on('ping', () => {
		pings += 1
	}))
	const t = new WsTransport({ url: `ws://127.0.0.1:${port}`, keepAliveMs: 100 })
	try {
		await t.connect()
		// Poll for the pings instead of counting inside one
		// fixed 600ms window: under load the 100ms timer
		// slips, but several pings must still arrive.
		const deadline = Date.now() + 5000
		while (pings < 4 && Date.now() < deadline) {
			await sleep(20)
		}

		assert.ok(pings >= 4, `expected several pings at a 100ms keepalive, got ${pings}`)
	} finally {
		t.dispose()
		wss.close()
	}
})
