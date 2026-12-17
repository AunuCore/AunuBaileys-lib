// fix327-c7-client-keepalive-clock.test.mjs — batch
// 3.0.27 cluster C7 item 61 (HB-1004 addendum 331).
//
// Both keepalive liveness checks (the client's iq-ping
// keepalive and the transport's protocol-ping keepalive)
// measured silence with the wall clock: a forward
// wall-clock jump (NTP correction, VM resume) aged the
// last-activity stamp past the threshold and closed the
// connection at the next tick, however healthy it was.
// Liveness now measures elapsed time on the monotonic
// clock, which wall jumps cannot move: silence still
// closes the session, but only after real elapsed time.

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { WebSocketServer } from 'ws'

import { createClient } from '../dist/esm/client/index.js'
import { generateX25519KeyPair } from '../dist/esm/kernel/session/index.js'
import { WsTransport } from '../dist/esm/kernel/transport/index.js'
import { startFakeServer } from './helpers/fake-server.mjs'

const registeredCreds = () => {
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	return {
		identityKey: { public: identity.publicKey, private: identity.privateKey },
		noiseKey: { public: noise.publicKey, private: noise.privateKey },
		registrationId: 4242,
		me: { id: '6212345@s.whatsapp.net', name: 'Rig User' }
	}
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const waitFor = async (predicate, label, timeoutMs = 5000) => {
	const deadline = performance.now() + timeoutMs
	while (performance.now() < deadline) {
		if (predicate()) {
			return
		}

		await sleep(5)
	}

	throw new Error(`timed out waiting for ${label}`)
}

const isPing = (node) => node.tag === 'iq' && node.attrs?.xmlns === 'w:p' && Array.isArray(node.content) && node.content[0]?.tag === 'ping'

test('HB-1004 add.331: a forward wall-clock jump does not close the client session early', async () => {
	let answering = true
	const rig = await startFakeServer({
		script: (node) => {
			if (answering && node.tag === 'iq' && node.attrs?.id) {
				return { tag: 'iq', attrs: { id: node.attrs.id, type: 'result', from: '@s.whatsapp.net' }, content: [] }
			}

			return undefined
		}
	})
	const client = createClient({
		url: rig.url,
		certRootPublicKey: rig.rootPublicKey,
		certRootSerial: 0,
		initialCreds: registeredCreds(),
		keepAliveIntervalMs: 50,
		reconnect: { enabled: false }
	})
	const realDateNow = Date.now
	try {
		await client.connect()
		assert.equal(client.session.state(), 'registered')
		await waitFor(() => rig.receivedNodes.filter(isPing).length >= 2, 'keepalive pings flow')
		// The wall clock jumps an hour forward and the peer
		// goes quiet at the same moment. Real silence is
		// only a few hundred milliseconds — far inside the
		// interval + 5 s grace — so no liveness verdict may
		// fire yet. A wall-clock check reads the jump as an
		// hour of silence and closes at the next tick.
		answering = false
		Date.now = () => realDateNow() + 3_600_000
		await sleep(400)
		assert.equal(client.session.state(), 'registered', 'the jump must not be read as an hour of silence')
		// The peer answers again: the session stands and a
		// fresh query round-trips over it. (The keepalive
		// ping issued during the silence may still be in
		// flight, so ping-count growth is not the signal.)
		answering = true
		const reply = await client.query(
			{ tag: 'iq', attrs: { to: '@s.whatsapp.net', type: 'get', xmlns: 'w:p' }, content: [{ tag: 'ping', attrs: {} }] },
			3000
		)
		assert.equal(reply.attrs?.type, 'result')
		assert.equal(client.session.state(), 'registered')
	} finally {
		Date.now = realDateNow
		await client.end().catch(() => {})
		await rig.close()
	}
})

test('HB-1004 add.331: a forward wall-clock jump does not terminate the transport early', async () => {
	const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' })
	await new Promise((resolve) => wss.on('listening', resolve))
	let serverSocket
	wss.on('connection', (socket) => {
		serverSocket = socket
	})
	const transport = new WsTransport({ url: `ws://127.0.0.1:${wss.address().port}`, keepAliveMs: 50 })
	const closes = []
	transport.onClose((info) => closes.push(info))
	const realDateNow = Date.now
	try {
		await transport.connect()
		await sleep(120)
		// Stop the peer's pongs (pause its TCP socket) and
		// jump the wall clock an hour. Real silence is a few
		// hundred ms, inside the 1 s liveness floor.
		serverSocket._socket.pause()
		Date.now = () => realDateNow() + 3_600_000
		await sleep(400)
		assert.equal(closes.length, 0, 'the jump must not be read as an hour of silence')
		assert.equal(transport.state, 'open')
	} finally {
		Date.now = realDateNow
		transport.dispose()
		serverSocket?.terminate()
		await new Promise((resolve) => wss.close(resolve))
	}
})

test('HB-1004 add.331 control: a silent peer is still closed as lost', async () => {
	const rig = await startFakeServer({
		script: () => undefined
	})
	const client = createClient({
		url: rig.url,
		certRootPublicKey: rig.rootPublicKey,
		certRootSerial: 0,
		initialCreds: registeredCreds(),
		keepAliveIntervalMs: 50,
		reconnect: { enabled: false }
	})
	try {
		await client.connect()
		assert.equal(client.session.state(), 'registered')
		// No answers at all: silence past interval + grace
		// (5 s) must still close the session as lost.
		await waitFor(() => client.session.state() !== 'registered', 'the silent session is closed', 12_000)
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})
