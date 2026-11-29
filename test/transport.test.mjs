// L0 transport tests against the local fake server (plain WebSocket
// level): connect/send/receive/close/dispose state hygiene.

import assert from 'node:assert/strict'
import test from 'node:test'

import { WsTransport } from '../dist/esm/kernel/transport/index.js'
import { startFakeServer } from './helpers/fake-server.mjs'

test('transport connects, reports state, and disposes to zero handlers', async () => {
	const rig = await startFakeServer()
	try {
		const transport = new WsTransport({ url: rig.url })
		assert.equal(transport.state, 'idle')
		await transport.connect()
		assert.equal(transport.state, 'open')
		await assert.rejects(
			() => transport.connect(),
			(err) => err.name === 'TransportError' && err.code === 'transport/bad-state'
		)
		await transport.close()
		assert.equal(transport.state, 'closed')
		transport.dispose()
		assert.equal(transport.state, 'closed') // dispose is terminal; state stays 'closed', sends now fail as disposed
		assert.equal(transport.handlerCount, 0)
		transport.dispose() // idempotent
	} finally {
		await rig.close()
	}
})

test('sending on a non-open transport throws a structured error synchronously', () => {
	const transport = new WsTransport({ url: 'ws://127.0.0.1:1' })
	assert.throws(
		() => transport.send(new Uint8Array([1])),
		(err) => err.name === 'TransportError' && err.code === 'transport/not-open'
	)
	transport.dispose()
})

test('connecting to a dead endpoint rejects with a structured error', async () => {
	const transport = new WsTransport({ url: 'ws://127.0.0.1:1', connectTimeoutMs: 3000 })
	await assert.rejects(
		() => transport.connect(),
		(err) => err.name === 'TransportError'
	)
	transport.dispose()
})
