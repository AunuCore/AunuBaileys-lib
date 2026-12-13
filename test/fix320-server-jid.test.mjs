// HB-1035 addendum 4: server-directed iqs must address the server
// with the recorded JID-pair form ('@s.whatsapp.net', empty user
// list), not the bare token spelling. Field captures (2026-12-11,
// 2026-12-12): the w:p ping addressed to bare 's.whatsapp.net' went
// unanswered and the registered session died at success+55s, while
// JID-pair-addressed housekeeping resolved. The golden ping bytes
// below are the healthy recorded flow's encoding of the same stanza.

import assert from 'node:assert/strict'
import test from 'node:test'

import { decodeNode, encodeNode, parseJid, parseServerAddress } from '../dist/esm/kernel/codec/index.js'
import { SERVER_JID, isServerJid } from '../dist/esm/services/iq.js'
import { createClient } from '../dist/esm/client/index.js'
import { generateX25519KeyPair } from '../dist/esm/kernel/session/index.js'
import { startFakeServer } from './helpers/fake-server.mjs'

const hex = (bytes) => Buffer.from(bytes).toString('hex')

test('HB-1035 add. 4: ping addressed to the server JID encodes byte-identical to the recorded flow', () => {
	const ping = {
		tag: 'iq',
		attrs: { id: 'A1B2C3D4E5F60708', to: '@s.whatsapp.net', type: 'get', xmlns: 'w:p' },
		content: [{ tag: 'ping', attrs: {} }]
	}
	assert.equal(hex(encodeNode(ping)), '00f80a1908fb08a1b2c3d4e5f6070811fa000304291657f801f80156')
})

test('HB-1035 add. 4: the canonical server JID is the JID-pair spelling', () => {
	assert.equal(SERVER_JID, '@s.whatsapp.net')
	assert.equal(isServerJid('@s.whatsapp.net'), true)
	assert.equal(isServerJid('s.whatsapp.net'), true)
	assert.equal(isServerJid('123@s.whatsapp.net'), false)
})

test('HB-1035 add. 4: bare server addresses encode as JID pair with empty user and round-trip', () => {
	for (const address of ['@s.whatsapp.net', '@g.us']) {
		const node = { tag: 'a', attrs: { zz: address } }
		const encoded = encodeNode(node)
		const pairAt = encoded.indexOf(250)
		assert.ok(pairAt > 0, `${address} must carry the JID_PAIR tag`)
		assert.equal(encoded[pairAt + 1], 0, `${address} user list must be LIST_EMPTY`)
		assert.equal(decodeNode(encoded).attrs.zz, address)
	}
})

test('HB-1035 add. 4: only recorded server addresses take the JID-pair form', () => {
	assert.equal(parseServerAddress('@s.whatsapp.net'), 's.whatsapp.net')
	assert.equal(parseServerAddress('@g.us'), 'g.us')
	assert.equal(parseServerAddress('@evil.example'), undefined)
	assert.equal(parseServerAddress(' @s.whatsapp.net'), undefined)
	assert.equal(parseServerAddress('@s.whatsapp.net:1'), undefined)
	assert.equal(parseServerAddress('123@s.whatsapp.net'), undefined)
	assert.equal(parseServerAddress('s.whatsapp.net'), undefined)
	// The bare spelling stays a plain token: spelling is load-bearing,
	// which is why SERVER_JID carries the '@' form.
	const bare = encodeNode({ tag: 'a', attrs: { zz: 's.whatsapp.net' } })
	assert.equal(bare.indexOf(250), -1)
})

test('HB-1035 add. 4: identity parsing still rejects the empty user', () => {
	assert.equal(parseJid('@s.whatsapp.net'), undefined)
	assert.equal(parseJid('@g.us'), undefined)
})

test('HB-1035 add. 5: the client keepalive ping and passive iq address the server JID-pair form', async () => {
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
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
		initialCreds: {
			identityKey: { public: identity.publicKey, private: identity.privateKey },
			noiseKey: { public: noise.publicKey, private: noise.privateKey },
			registrationId: 4242,
			me: { id: '12345@s.whatsapp.net', name: 'Rig User' }
		},
		// 250 ms cadence: the transport liveness window is 3 cycles, and
		// a 60 ms cadence starves under CPU contention (pong round-trip
		// in-process) — the HB-1023 flake shape.
		keepAliveIntervalMs: 250,
		reconnect: { enabled: false }
	})
	try {
		await client.connect()
		const deadline = Date.now() + 5000
		let ping
		while (Date.now() < deadline && !ping) {
			ping = rig.receivedNodes.find(
				(node) => node.tag === 'iq' && node.attrs?.xmlns === 'w:p' && Array.isArray(node.content) && node.content[0]?.tag === 'ping'
			)
			if (!ping) {
				await new Promise((resolve) => setTimeout(resolve, 5))
			}
		}

		assert.ok(ping, 'keepalive ping must reach the rig')
		assert.equal(ping.attrs.to, '@s.whatsapp.net')
		const passive = rig.receivedNodes.find((node) => node.tag === 'iq' && node.attrs?.xmlns === 'passive')
		assert.ok(passive, 'passive iq must reach the rig')
		assert.equal(passive.attrs.to, '@s.whatsapp.net')
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})
