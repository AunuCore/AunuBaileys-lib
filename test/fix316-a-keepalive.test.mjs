// fix316-a-keepalive.test.mjs — HB-1023 regression tests.
//
// The client held an open session with WebSocket ping frames
// only; the server drops a connection that sends no iq ping
// (xmlns 'w:p') for roughly two keepalive intervals, so a
// registered session died with close 428 about a minute after
// opening. The client now sends the iq ping itself once the
// session opens (every transport path), announces passive
// 'active' on registration, and closes a connection that stays
// silent past the interval plus grace. Fully offline against
// the fake-server rig.

import assert from 'node:assert/strict'
import test from 'node:test'

import { createClient } from '../dist/esm/client/index.js'
import { generateX25519KeyPair } from '../dist/esm/kernel/session/index.js'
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

const waitFor = async (predicate, label, timeoutMs = 5000) => {
	const deadline = Date.now() + timeoutMs
	while (Date.now() < deadline) {
		if (predicate()) {
			return
		}

		await new Promise((resolve) => setTimeout(resolve, 5))
	}

	throw new Error(`timed out waiting for ${label}`)
}

const isPing = (node) =>
	node.tag === 'iq' && node.attrs?.xmlns === 'w:p' && Array.isArray(node.content) && node.content[0]?.tag === 'ping'

const isPassiveActive = (node) =>
	node.tag === 'iq' &&
	node.attrs?.xmlns === 'passive' &&
	node.attrs?.type === 'set' &&
	Array.isArray(node.content) &&
	node.content[0]?.tag === 'active'

test('HB-1023: registered session sends passive active and iq pings on the keepalive interval', async () => {
	const rig = await startFakeServer({
		script: (node) => {
			if (node.tag === 'iq' && node.attrs?.id) {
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
		keepAliveIntervalMs: 60,
		reconnect: { enabled: false }
	})
	try {
		await client.connect()
		assert.equal(client.session.state(), 'registered')
		await waitFor(() => rig.receivedNodes.some(isPassiveActive), 'passive active iq')
		await waitFor(() => rig.receivedNodes.filter(isPing).length >= 2, 'two iq pings')
		const ping = rig.receivedNodes.find(isPing)
		// HB-1035 addendum 32: the ping addresses the server in
		// the JID-pair form the donor encoder emits, which
		// decodes to the '@'-prefixed spelling.
		assert.equal(ping.attrs.to, '@s.whatsapp.net')
		assert.equal(ping.attrs.type, 'get')
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})

test('HB-1023: keepalive stops after end() — no pings from a closed client', async () => {
	const rig = await startFakeServer({
		script: (node) => {
			if (node.tag === 'iq' && node.attrs?.id) {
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
	try {
		await client.connect()
		await waitFor(() => rig.receivedNodes.filter(isPing).length >= 1, 'first iq ping')
		await client.end()
		const countAtEnd = rig.receivedNodes.filter(isPing).length
		await new Promise((resolve) => setTimeout(resolve, 220))
		assert.equal(rig.receivedNodes.filter(isPing).length, countAtEnd)
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})

test('HB-1023: a silent peer is closed as lost past interval plus grace', async () => {
	const rig = await startFakeServer({ script: () => undefined })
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
		const closed = new Promise((resolve) => client.events.on('close', resolve))
		const info = await Promise.race([
			closed,
			new Promise((_, reject) => setTimeout(() => reject(new Error('liveness close never fired')), 9000))
		])
		assert.equal(info.unexpected, true)
		// Pings went out while the peer stayed silent; the close is
		// the liveness verdict, not a ping failure.
		assert.ok(rig.receivedNodes.filter(isPing).length >= 1)
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})
