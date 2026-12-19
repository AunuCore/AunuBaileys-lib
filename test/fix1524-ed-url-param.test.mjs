// fix1524-ed-url-param.test.mjs — HB-1035 addendum 55.
//
// Field evidence (diag.17-19, 19 Dec 2026): login payload and
// ping stanza are byte-identical to the healthy flight, yet
// the server sends only offline count=0 — no dirty, no
// offline_preview — never answers ping, and closes at ~50s.
// The donor socket construction appends the edge routing
// blob as the ED query parameter on wss urls; v3 connected
// without it, landing on an edge that authenticates but does
// not hold the device queue.

import assert from 'node:assert/strict'
import test from 'node:test'

import { createClient } from '../dist/esm/client/index.js'
import { generateX25519KeyPair } from '../dist/esm/kernel/session/index.js'

const creds = () => {
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	return {
		identityKey: { public: identity.publicKey, private: identity.privateKey },
		noiseKey: { public: noise.publicKey, private: noise.privateKey },
		registrationId: 4242,
		me: { id: '6212345@s.whatsapp.net', name: 'Rig User' }
	}
}

const captureUrl = async (options) => {
	let seen
	const client = createClient({
		initialCreds: creds(),
		reconnect: { enabled: false },
		transportFactory: (url) => {
			seen = url
			throw new Error('stop here')
		},
		...options
	})
	await client.connect().catch(() => {})
	await client.end().catch(() => {})
	return seen
}

test('a wss url gains the ED parameter from routingInfo', async () => {
	const routing = new Uint8Array([0x01, 0x02, 0x03, 0x04, 0x05, 0x06])
	const url = await captureUrl({ url: 'wss://web.whatsapp.com/ws/chat', routingInfo: routing })
	assert.equal(url, `wss://web.whatsapp.com/ws/chat?ED=${Buffer.from(routing).toString('base64url')}`)
})

test('no routingInfo connects verbatim', async () => {
	const url = await captureUrl({ url: 'wss://web.whatsapp.com/ws/chat' })
	assert.equal(url, 'wss://web.whatsapp.com/ws/chat')
})

test('a host-supplied ED parameter is left untouched', async () => {
	const url = await captureUrl({ url: 'wss://web.whatsapp.com/ws/chat?ED=hostvalue', routingInfo: new Uint8Array([9, 9]) })
	assert.equal(url, 'wss://web.whatsapp.com/ws/chat?ED=hostvalue')
})

test('a ws url connects verbatim even with routingInfo', async () => {
	const url = await captureUrl({ url: 'ws://127.0.0.1:9/ws', routingInfo: new Uint8Array([9, 9]) })
	assert.equal(url, 'ws://127.0.0.1:9/ws')
})
