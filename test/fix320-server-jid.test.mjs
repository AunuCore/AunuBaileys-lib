// HB-1035 addendum 14 (superseding addenda 4/5): server-directed
// iqs address the server with the plain domain string, which the
// encoder writes as its single dictionary token — the byte form
// the recorded healthy flow emits. Addenda 4/5 aligned the other
// way (the JID-pair form '@s.whatsapp.net') on a misread of the
// encoder's output; the addendum-14 dive byte-compared the
// healthy flight ping against this tree's ping and refuted it:
// healthy `11 03` (to = token 3), v3 `11 fa 00 03` (to = JID
// pair). The golden ping bytes below are the healthy recorded
// flow's encoding of the same stanza, attribute order included
// (id, to, type, xmlns).

import assert from 'node:assert/strict'
import test from 'node:test'

import { decodeNode, encodeNode, parseJid, parseServerAddress } from '../dist/esm/kernel/codec/index.js'
import { GROUP_SERVER_JID, SERVER_JID, isServerJid } from '../dist/esm/services/iq.js'
import { createClient } from '../dist/esm/client/index.js'
import { generateX25519KeyPair } from '../dist/esm/kernel/session/index.js'
import { startFakeServer } from './helpers/fake-server.mjs'

const hex = (bytes) => Buffer.from(bytes).toString('hex')

test('HB-1035 add. 14: ping addressed to the server encodes byte-identical to the recorded healthy flow', () => {
	const ping = {
		tag: 'iq',
		attrs: { id: 'A1B2C3D4E5F60708', to: SERVER_JID, type: 'get', xmlns: 'w:p' },
		content: [{ tag: 'ping', attrs: {} }]
	}
	// 11 03 = to: dictionary token 3 ('s.whatsapp.net'); the
	// addendum-4 golden carried 11 fa 00 03 (JID pair) here.
	assert.equal(hex(encodeNode(ping)), '00f80a1908fb08a1b2c3d4e5f60708110304291657f801f80156')
})

test('HB-1035 add. 14: the canonical server address is the bare domain (token) spelling', () => {
	assert.equal(SERVER_JID, 's.whatsapp.net')
	assert.equal(GROUP_SERVER_JID, 'g.us')
	assert.equal(isServerJid('s.whatsapp.net'), true)
	// The JID-pair spelling inbound stanzas decode to still binds.
	assert.equal(isServerJid('@s.whatsapp.net'), true)
	assert.equal(isServerJid('123@s.whatsapp.net'), false)
})

test('HB-1035 add. 14: server addresses encode as their dictionary token, in either spelling', () => {
	for (const [address, token] of [
		['s.whatsapp.net', 3],
		['@s.whatsapp.net', 3],
		['g.us', 28],
		['@g.us', 28]
	]) {
		const node = { tag: 'a', attrs: { zz: address } }
		const encoded = encodeNode(node)
		assert.equal(encoded.indexOf(250), -1, `${address} must not carry the JID_PAIR tag`)
		assert.ok(encoded.includes(token), `${address} must carry dictionary token ${token}`)
		assert.equal(decodeNode(encoded).attrs.zz, address.replace('@', ''), `${address} decodes to the bare domain`)
	}
})

test('HB-1035 add. 14: only recorded server addresses take the token form', () => {
	assert.equal(parseServerAddress('@s.whatsapp.net'), 's.whatsapp.net')
	assert.equal(parseServerAddress('@g.us'), 'g.us')
	assert.equal(parseServerAddress('@evil.example'), undefined)
	assert.equal(parseServerAddress(' @s.whatsapp.net'), undefined)
	assert.equal(parseServerAddress('@s.whatsapp.net:1'), undefined)
	assert.equal(parseServerAddress('123@s.whatsapp.net'), undefined)
	assert.equal(parseServerAddress('s.whatsapp.net'), undefined)
})

test('HB-1035 add. 14: identity parsing still rejects the empty user', () => {
	assert.equal(parseJid('@s.whatsapp.net'), undefined)
	assert.equal(parseJid('@g.us'), undefined)
})

test('HB-1035 add. 14: the client keepalive ping and passive iq address the server token form', async () => {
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
		const deadline = Date.now() + 30_000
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
		assert.equal(ping.attrs.to, 's.whatsapp.net')
		const passive = rig.receivedNodes.find((node) => node.tag === 'iq' && node.attrs?.xmlns === 'passive')
		assert.ok(passive, 'passive iq must reach the rig')
		assert.equal(passive.attrs.to, 's.whatsapp.net')
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})
