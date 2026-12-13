// fix315-d-socket.test.mjs — 3.0.15 regression tests (heartbeat
// run-2555, socket/pairing focus):
// - HB-1004 add. 53: cross-handler/module/input aliasing — the
//   same bytes and the same Error reached every WsTransport
//   handler (and the connect rejection), the module-level
//   wa-version headers were handed live to fetchImpl, and
//   composeClientPayload aliased the caller's key bytes.
// Fully offline; loopback WebSocket server only.

import assert from 'node:assert/strict'
import test from 'node:test'

import { WebSocketServer } from 'ws'

import { composeClientPayload } from '../dist/esm/client/payload.js'
import { fetchLatestWaWebVersion } from '../dist/esm/client/wa-version.js'
import { WsTransport } from '../dist/esm/kernel/transport/ws-transport.js'

const tick = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms))

test('HB-1004 add. 53: each onData handler receives its own bytes copy', async () => {
	const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
	await new Promise((resolve) => server.on('listening', resolve))
	const port = server.address().port
	server.on('connection', (ws) => {
		ws.send(Buffer.from([1, 2, 3]))
		setTimeout(() => ws.send(Buffer.from([4, 5, 6])), 30)
	})
	const transport = new WsTransport({ url: `ws://127.0.0.1:${port}` })
	const seen = []
	let first = true
	transport.onData((bytes) => {
		if (first) {
			bytes[0] = 238
		}
	})
	transport.onData((bytes) => {
		seen.push([...bytes])
		first = false
	})
	await transport.connect()
	await tick(80)
	assert.deepEqual(seen[0], [1, 2, 3], 'the first handler mutation must not rewrite the frame')
	assert.deepEqual(seen[1], [4, 5, 6])
	transport.dispose()
	await new Promise((resolve) => server.close(resolve))
})

test('HB-1004 add. 53: each onError handler and the rejection get their own Error copy', async () => {
	const cleanSeen = []
	// The constructor now refuses unparseable urls outright
	// (transport/bad-options); a parseable dead-end url still
	// fails at connect, which is what this test exercises.
	const clean = new WsTransport({ url: 'ws://127.0.0.1:1/' })
	clean.onError((error) => cleanSeen.push(error.code))
	clean.onError((error) => cleanSeen.push(error.code))
	await assert.rejects(clean.connect(), (error) => error.code === 'transport/connect-failed')
	assert.deepEqual(cleanSeen, ['transport/connect-failed', 'transport/connect-failed'])
	clean.dispose()

	const seen = []
	const transport = new WsTransport({ url: 'ws://127.0.0.1:1/' })
	transport.onError((error) => {
		error.code = 'HACKED'
	})
	transport.onError((error) => seen.push(error.code))
	await assert.rejects(transport.connect(), (error) => error.code === 'transport/connect-failed')
	assert.deepEqual(seen, ['transport/connect-failed'])
	transport.dispose()
})

test('HB-1004 add. 53: wa-version headers are a fresh object per fetch', async () => {
	const captures = []
	const fetchImpl = async (_url, init) => {
		captures.push({ ua: init.headers['user-agent'], keys: Object.keys(init.headers).sort().join(',') })
		init.headers['user-agent'] = 'HACKED'
		delete init.headers['sec-fetch-site']
		return { ok: false, status: 500, text: async () => '' }
	}
	await fetchLatestWaWebVersion({ fetchImpl })
	await fetchLatestWaWebVersion({ fetchImpl })
	assert.equal(captures[0].ua.startsWith('Mozilla'), true)
	assert.equal(captures[1].ua.startsWith('Mozilla'), true, 'the first fetch mutation must not poison later fetches')
	assert.equal(captures[1].keys, 'sec-fetch-site,user-agent')
})

test('HB-1004 add. 53: composeClientPayload copies the caller key bytes', () => {
	const identityPublic = new Uint8Array(32).fill(7)
	const signedPublic = new Uint8Array(32).fill(8)
	const signature = new Uint8Array(64).fill(9)
	const creds = {
		registrationId: 42,
		identityKey: { publicKey: identityPublic, privateKey: new Uint8Array(32).fill(1) },
		noiseKey: { publicKey: new Uint8Array(32).fill(2), privateKey: new Uint8Array(32).fill(3) }
	}
	const payload = composeClientPayload(creds, {}, { signedPreKey: { keyId: 1, publicKey: signedPublic, signature } })
	identityPublic[0] = 238
	signedPublic[0] = 239
	signature[0] = 240
	assert.deepEqual(
		[payload.devicePairingData.eIdent[0], payload.devicePairingData.eSkeyVal[0], payload.devicePairingData.eSkeySig[0]],
		[7, 8, 9]
	)
})
