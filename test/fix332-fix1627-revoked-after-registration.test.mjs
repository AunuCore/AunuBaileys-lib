// fix332-fix1627 — batch 3.0.32 item 59 (HB-1004 addendum 378,
// run-3073): liveness was judged only at registration. A
// ReconnectTimer callback revoked after schedule() threw
// inside the timer with its attempt already spent, so the
// reconnect silently never happened; a WsTransport handler
// revoked after onData threw on every invocation, was
// swallowed, and stayed registered, silently eating every
// message. Liveness is now re-judged at invocation: dead
// callbacks refuse/refund, dead handlers deregister and the
// loss surfaces on the error channel.

import assert from 'node:assert/strict'
import test, { after } from 'node:test'

import { WebSocketServer } from 'ws'

import { ReconnectTimer, WsTransport } from '../dist/esm/kernel/transport/index.js'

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

test('fix1627: a callback revoked after schedule refunds its attempt and stops', async () => {
	let calls = 0
	const { proxy, revoke } = Proxy.revocable(() => {
		calls += 1
	}, {})
	const timer = new ReconnectTimer({ baseMs: 20, factor: 1, maxMs: 20 }, proxy)
	assert.equal(timer.schedule(), 20)
	assert.equal(timer.attempts, 1)
	revoke()
	await sleep(80)
	assert.equal(calls, 0, 'the dead callback never runs')
	assert.equal(timer.attempts, 0, 'the attempt is refunded, not burned')
	assert.equal(timer.pending, false)
	timer.stop()
})

test('fix1627: schedule with an already-dead callback refuses without spending an attempt', () => {
	const { proxy, revoke } = Proxy.revocable(() => {}, {})
	const timer = new ReconnectTimer({ baseMs: 20, factor: 1, maxMs: 20 }, proxy)
	revoke()
	assert.throws(() => timer.schedule(), (err) => err && err.code === 'transport/bad-options')
	assert.equal(timer.attempts, 0)
	assert.equal(timer.pending, false)
	timer.stop()
})

test('fix1627: a live callback still fires', async () => {
	let calls = 0
	const timer = new ReconnectTimer({ baseMs: 20, factor: 1, maxMs: 20 }, () => {
		calls += 1
	})
	timer.schedule()
	await waitFor(() => calls >= 1)
	assert.equal(timer.attempts, 1)
	timer.stop()
})

test('fix1627: a data handler revoked after registration is deregistered and surfaced', async () => {
	const rig = await startWsServer()
	const transport = new WsTransport({ url: rig.url })
	try {
		const errors = []
		transport.onError((err) => errors.push(err))
		let calls = 0
		const { proxy, revoke } = Proxy.revocable(() => {
			calls += 1
		}, {})
		transport.onData(proxy)
		assert.equal(transport.handlerCount, 2)
		revoke()
		await transport.connect()
		await waitFor(() => rig.sockets.length >= 1)
		rig.sockets[0].send(Buffer.from([1, 2, 3]))
		await waitFor(() => transport.handlerCount === 1)
		assert.equal(calls, 0, 'the dead handler never runs')
		assert.equal(transport.handlerCount, 1, 'the dead handler is deregistered')
		assert.ok(errors.some((err) => err.code === 'transport/bad-handler'), 'the loss surfaces on the error channel')
	} finally {
		transport.dispose()
		await rig.close()
	}
})

test('fix1627: a live data handler still receives', async () => {
	const rig = await startWsServer()
	const transport = new WsTransport({ url: rig.url })
	try {
		const received = []
		transport.onData((bytes) => received.push(bytes.length))
		await transport.connect()
		await waitFor(() => rig.sockets.length >= 1)
		rig.sockets[0].send(Buffer.from([1, 2, 3]))
		await waitFor(() => received.length >= 1)
		assert.deepEqual(received, [3])
		assert.equal(transport.handlerCount, 1)
	} finally {
		transport.dispose()
		await rig.close()
	}
})
