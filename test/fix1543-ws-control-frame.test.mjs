// fix1543-ws-control-frame.test.mjs — HB-1035 addendum 62.
//
// Field evidence (diag.25): a host transport forwarded WS
// pong control frames (8a 00) as data chunks; the
// reassembler read them as a frame-length prefix
// (0x8a008a), under the frame cap, and silently absorbed
// every later frame as partial bytes — the ping result
// never surfaced and the server closed the unestablished
// session. A chunk that is exactly one WS control frame at
// a frame boundary is transport noise and must be dropped
// before the reassembler.

import assert from 'node:assert/strict'
import test from 'node:test'

import { createClient } from '../dist/esm/client/index.js'
import { generateX25519KeyPair } from '../dist/esm/kernel/session/index.js'
import { startFakeServer } from './helpers/fake-server.mjs'

test('WS pong chunks do not poison the reassembler; the next stanza still surfaces', async () => {
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	const rig = await startFakeServer({
		script: (node) => {
			if (node.tag === 'iq' && node.attrs?.id) {
				return { tag: 'iq', attrs: { id: node.attrs.id, type: 'result', from: 's.whatsapp.net' }, content: [] }
			}
			return undefined
		}
	})
	const client = createClient({
		url: rig.url,
		certRootPublicKey: rig.rootPublicKey,
		certRootSerial: 0,
		initialCreds: {
			identityKey: { public: identity.publicKey, private: identity.privateKey },
			noiseKey: { public: noise.publicKey, private: noise.privateKey },
			registrationId: 4242,
			me: { id: '6212345@s.whatsapp.net', name: 'Rig User' }
		},
		reconnect: { enabled: false }
	})
	const seen = []
	try {
		const connecting = client.connect()
		const hsDeadline = Date.now() + 30_000
		while (Date.now() < hsDeadline && rig.clientPayloads.length < 1) {
			await new Promise((resolve) => setTimeout(resolve, 5))
		}
		rig.sendNode({ tag: 'success', attrs: { t: '1700000000' }, content: [] })
		await connecting
		await new Promise((resolve) => setTimeout(resolve, 200))
		// Two pong control frames forwarded as data, then a
		// ping query whose result must still surface.
		rig.sendRaw(new Uint8Array([0x8a, 0x00]))
		rig.sendRaw(new Uint8Array([0x8a, 0x00]))
		const reply = await client.session.query(
			{ tag: 'iq', attrs: { type: 'get', xmlns: 'w:p', to: 's.whatsapp.net' }, content: [{ tag: 'ping', attrs: {} }] },
			10_000
		)
		seen.push(reply)
		assert.ok(seen.length >= 1, 'ping result after pong chunks surfaces')
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})
