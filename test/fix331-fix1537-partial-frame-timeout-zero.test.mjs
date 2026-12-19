// fix1537 — HB-527 addendum 7: partialFrameTimeoutMs: 0
// armed the 30 s default stall deadline instead of
// disabling it — the transport priced 0 through
// positiveMsOr while the reassembler above it treats 0
// as disabled, so a host disabling the deadline still
// lost stalled sessions to it. The transport now takes
// the reassembler's semantics.

import assert from 'node:assert/strict'
import test from 'node:test'
import { WebSocketServer } from 'ws'

import { WsTransport } from '../dist/esm/kernel/transport/index.js'

const withTransport = async (options, run) => {
	const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' })
	await new Promise((resolve) => wss.once('listening', resolve))
	const port = wss.address().port
	const transport = new WsTransport({ url: `ws://127.0.0.1:${port}`, ...options })
	try {
		await transport.connect()
		await run(transport)
	} finally {
		transport.dispose()
		await new Promise((resolve) => wss.close(resolve))
	}
}

test('partialFrameTimeoutMs 0 arms no stall deadline', async () => {
	await withTransport({ partialFrameTimeoutMs: 0 }, async (transport) => {
		transport.notePartialFramePending(true)
		assert.equal(transport.partialFrameTimeoutPending, false)
	})
})

test('control: a positive timeout arms the stall deadline', async () => {
	await withTransport({ partialFrameTimeoutMs: 5000 }, async (transport) => {
		transport.notePartialFramePending(true)
		assert.equal(transport.partialFrameTimeoutPending, true)
		transport.notePartialFramePending(false)
		assert.equal(transport.partialFrameTimeoutPending, false)
	})
})

test('control: the default timeout arms the stall deadline', async () => {
	await withTransport({}, async (transport) => {
		transport.notePartialFramePending(true)
		assert.equal(transport.partialFrameTimeoutPending, true)
	})
})
