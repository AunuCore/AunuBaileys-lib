// fix1456 (HB-930 addendum 2): WsTransport reset its
// reconnect attempt count on every open, so a peer that
// accepts then drops at once reconnected at the base
// delay forever and backoff escalation never happened.
// The attempt reset is now earned only by outliving a
// short stability window: instant drops escalate, a
// lived session resets as before.

import assert from 'node:assert/strict'
import test from 'node:test'

import { WebSocketServer } from 'ws'

import { WsTransport } from '../dist/esm/kernel/transport/index.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const waitFor = async (condition, label, timeoutMs = 10000) => {
	const deadline = Date.now() + timeoutMs
	while (Date.now() < deadline) {
		if (condition()) {
			return
		}

		await sleep(5)
	}

	throw new Error(`timed out waiting for ${label}`)
}

// onConnection(index, socket): script each accepted
// socket. Returns the rig with connection timestamps.
const startServer = async (onConnection) => {
	const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' })
	await new Promise((resolve) => wss.on('listening', resolve))
	const arrivals = []
	wss.on('connection', (socket) => {
		arrivals.push(Date.now())
		onConnection(arrivals.length - 1, socket)
	})
	return {
		url: `ws://127.0.0.1:${wss.address().port}`,
		arrivals,
		close: () => new Promise((resolve) => wss.close(resolve))
	}
}

test('fix1456: an accept-then-drop peer escalates its reconnect delay instead of hammering at base', async () => {
	const rig = await startServer((_index, socket) => socket.close())
	const transport = new WsTransport({ url: rig.url, reconnect: { baseMs: 25, factor: 10, maxMs: 10_000 } })
	try {
		await transport.connect()
		await waitFor(() => rig.arrivals.length >= 4, 'four connection attempts')
		const gaps = rig.arrivals.slice(1).map((at, i) => at - rig.arrivals[i])
		// Each gap carries the close-handshake and connect
		// overhead on top of the scheduled delay (25, then
		// 250, then 2500), so the verdict is relative: the
		// gaps grow by roughly the escalation steps.
		assert.ok(gaps[1] > gaps[0] + 100, `second retry escalates past base (gaps ${gaps.join(',')}ms)`)
		assert.ok(gaps[2] > gaps[1] + 1000, `third retry escalates further (gaps ${gaps.join(',')}ms)`)
	} finally {
		transport.dispose()
		await rig.close()
	}
})

test('fix1456 control: a session that outlives the stability window earns the reset', async () => {
	const rig = await startServer((index, socket) => {
		if (index === 2) {
			// The third session lives past the window,
			// then drops.
			setTimeout(() => socket.close(), 1200)
		} else {
			socket.close()
		}
	})
	const transport = new WsTransport({ url: rig.url, reconnect: { baseMs: 25, factor: 10, maxMs: 10_000 } })
	try {
		await transport.connect()
		await waitFor(() => rig.arrivals.length >= 4, 'four connection attempts')
		const gaps = rig.arrivals.slice(1).map((at, i) => at - rig.arrivals[i])
		assert.ok(gaps[1] > gaps[0] + 100, `instant drops escalated before the lived session (gaps ${gaps.join(',')}ms)`)
		const afterLived = rig.arrivals[3] - rig.arrivals[2] - 1200
		assert.ok(afterLived < gaps[1] - 100, `the lived session reset the backoff to base (retry gap ${afterLived}ms vs escalated ${gaps[1]}ms)`)
	} finally {
		transport.dispose()
		await rig.close()
	}
})
