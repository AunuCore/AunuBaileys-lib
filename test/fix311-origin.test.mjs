// Fix 3.0.11 regression test for HB-962: the client's DEFAULT
// transport factory sent no Origin header on the WebSocket upgrade,
// and an Origin-enforcing gateway refuses the upgrade before the
// Noise handshake — no default-factory client could ever connect to
// the real gateway (proven live by the Tenka 3.0.10 attempt, 9 Dec
// 2026, and by the parent probe p962-origin-parent.mjs).
//
// Fully offline: a loopback ws server enforces the gateway's rule
// (upgrade rejected 403 unless Origin is exactly the web origin).
//   A. Default factory: the upgrade carries the Origin header, the
//      socket opens, and the first flight (stream intro + ClientHello)
//      flows.
//   B. Host headers via the ClientOptions `headers` knob are merged
//      over the wire default and reach the upgrade.
//   C. A host Origin override wins over the default (and is then
//      refused by the enforcing server, proving the override reached
//      the wire).

import assert from 'node:assert/strict'
import test from 'node:test'

import { WebSocketServer } from 'ws'

import { createClient } from '../dist/esm/client/index.js'
import { generateX25519KeyPair } from '../dist/esm/kernel/session/index.js'

const EXPECTED_ORIGIN = 'https://web.whatsapp.com'

const fixtureCreds = () => {
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	return {
		identityKey: { public: identity.publicKey, private: identity.privateKey },
		noiseKey: { public: noise.publicKey, private: noise.privateKey },
		registrationId: 4242,
		me: { id: '6281234567890:20@s.whatsapp.net', name: 'Probe User' }
	}
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const startEnforcingServer = async () => {
	const observed = { upgrades: [], opened: 0, firstFramePrefix: null }
	const server = new WebSocketServer({
		port: 0,
		verifyClient: (info, callback) => {
			observed.upgrades.push({ ...info.req.headers })
			if (info.req.headers.origin === EXPECTED_ORIGIN) {
				callback(true)
			} else {
				callback(false, 403, 'Forbidden')
			}
		}
	})
	server.on('connection', (socket) => {
		observed.opened += 1
		socket.on('message', (data) => {
			if (observed.firstFramePrefix === null) {
				observed.firstFramePrefix = Array.from(data.subarray(0, 4))
			}
		})
	})
	await new Promise((resolve) => server.on('listening', resolve))
	return { server, observed, url: `ws://127.0.0.1:${server.address().port}` }
}

const attempt = async (url, extraOptions, observed) => {
	observed.upgrades = []
	observed.opened = 0
	observed.firstFramePrefix = null
	// The handshake resolves the wire version before the first
	// flight (auto-catch); the default resolver fetches it over
	// the real network, which made this test's fixed capture
	// window depend on fetch latency under load. The version
	// fetch has its own tests — inject an instant answer so
	// this test judges only the upgrade headers and the flight.
	const client = createClient({
		url,
		initialCreds: fixtureCreds(),
		fetchLatestVersion: async () => [2, 3000, 1056665813],
		...extraOptions
	})
	try {
		await Promise.race([client.connect().catch(() => {}), sleep(4000)])
	} finally {
		await client.end().catch(() => {})
		await client.dispose().catch(() => {})
	}
	await sleep(150)
}

test('HB-962: default factory sends the Origin header and the first flight flows', async () => {
	const { server, observed, url } = await startEnforcingServer()
	try {
		await attempt(url, {}, observed)
		assert.equal(observed.upgrades.length, 1)
		assert.equal(observed.upgrades[0].origin, EXPECTED_ORIGIN)
		assert.equal(observed.opened, 1)
		assert.deepEqual(observed.firstFramePrefix, [87, 65, 6, 3])
	} finally {
		server.close()
	}
})

test('HB-962: host headers merge over the wire default', async () => {
	const { server, observed, url } = await startEnforcingServer()
	try {
		await attempt(url, { headers: { 'X-Probe': 'hb962' } }, observed)
		assert.equal(observed.upgrades.length, 1)
		assert.equal(observed.upgrades[0].origin, EXPECTED_ORIGIN)
		assert.equal(observed.upgrades[0]['x-probe'], 'hb962')
		assert.equal(observed.opened, 1)
	} finally {
		server.close()
	}
})

test('HB-962: a host Origin override wins over the default', async () => {
	const { server, observed, url } = await startEnforcingServer()
	try {
		await attempt(url, { headers: { Origin: 'https://example.test' } }, observed)
		assert.equal(observed.upgrades.length, 1)
		assert.equal(observed.upgrades[0].origin, 'https://example.test')
		// The enforcing server refuses the overridden origin: the
		// override demonstrably reached the wire.
		assert.equal(observed.opened, 0)
		assert.equal(observed.firstFramePrefix, null)
	} finally {
		server.close()
	}
})
