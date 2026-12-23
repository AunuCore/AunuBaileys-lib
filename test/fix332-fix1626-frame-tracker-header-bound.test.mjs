// fix332-fix1626 — batch 3.0.32 item 58 (HB-527 addendum 9,
// run-3073): the frame-progress tracker counted parsed headers
// per message and broke permanently at header 1025, while the
// reassembler's bound counts completions — a legal message
// completing 1024 frames plus one trailing partial header
// parsed 1025 headers, broke the tracker, and the active
// stream then died partial-frame-timeout because completions
// could no longer re-anchor the deadline. The tracker now
// defers the unjudged tail to the next message (resume
// parsing) instead of breaking.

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

// `frames` complete 1-byte frames, then a trailing header
// promising a 10-byte body that has not arrived yet.
const burstWithPartialTail = (frames) => {
	const parts = []
	for (let i = 0; i < frames; i++) {
		parts.push(Buffer.from([0, 0, 1, 0x61]))
	}

	parts.push(Buffer.from([0, 0, 10]))
	return Buffer.concat(parts)
}

const runCase = async (frames) => {
	const rig = await startWsServer()
	const transport = new WsTransport({ url: rig.url, partialFrameTimeoutMs: 600 })
	const errors = []
	transport.onError((err) => errors.push(err))
	let receipts = 0
	transport.onData(() => {
		receipts += 1
	})
	try {
		await transport.connect()
		await waitFor(() => rig.sockets.length >= 1)
		rig.sockets[0].send(burstWithPartialTail(frames))
		await waitFor(() => receipts >= 1)
		const armAt = Date.now()
		transport.notePartialFramePending(true)
		assert.equal(transport.partialFrameTimeoutPending, true, 'the stall deadline is armed')
		// The trailing frame completes: the completion must
		// re-anchor the deadline (to ~600 ms past receipt).
		rig.sockets[0].send(Buffer.alloc(10, 0x62))
		await waitFor(() => receipts >= 2)
		// A second partial frame starts and completes: its
		// completion re-anchors again. Receipt-synchronised
		// sends keep the choreography load-insensitive: a
		// broken tracker never re-anchors, so its deadline
		// fires 600 ms after the arm regardless.
		await sleep(300)
		rig.sockets[0].send(Buffer.from([0, 0, 10, 1, 2, 3, 4, 5]))
		transport.notePartialFramePending(true)
		await waitFor(() => receipts >= 3)
		rig.sockets[0].send(Buffer.alloc(5, 0x63))
		await waitFor(() => receipts >= 4)
		// Assert past the un-reanchored fire time (arm+600)
		// and inside the re-anchored deadline (last receipt
		// +600): a broken tracker has fired and terminated
		// the socket by now; a working one has not.
		const assertAt = Math.max(armAt + 700, Date.now() + 50)
		await sleep(Math.max(0, assertAt - Date.now()))
		const timeouts = errors.filter((err) => err.code === 'transport/partial-frame-timeout')
		assert.deepEqual(timeouts, [], `no partial-frame-timeout for ${frames} frames + partial tail`)
		assert.equal(transport.state, 'open', 'the healthy stream survives')
	} finally {
		transport.dispose()
		await rig.close()
	}
}

test('fix1626: 1024 completions plus a partial header (1025 headers) does not break the tracker', async () => {
	await runCase(1024)
})

test('fix1626 control: 1023 completions plus a partial header stays healthy', async () => {
	await runCase(1023)
})
