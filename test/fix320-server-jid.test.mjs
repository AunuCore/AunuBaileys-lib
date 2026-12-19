// HB-1035 addendum 54 (superseding addendum 32): server-directed
// iqs address the server with the plain dictionary token
// (`11 03`) — the byte form the donor encoder emits, because
// its writeString checks the token dictionary before the JID
// path. Addendum 14 read the address this way and was right;
// addendum 32's donor dive read writeJid in isolation and
// pinned the JID-pair form (fa 00 03), which the server's
// ping handler drops silently (diag.17/18: every iq resolved
// except ping, session closed at ~50s). The @ spelling has
// no token and keeps the JID-pair form, donor parity.
// The golden ping bytes below are the donor encoding of the
// stanza, attribute order included (id, to, type, xmlns). The
// node-level canonical spelling stays the bare domain
// (SERVER_JID); only the wire form changed.

import assert from 'node:assert/strict'
import test from 'node:test'

import { decodeNode, encodeNode, parseJid, parseServerAddress } from '../dist/esm/kernel/codec/index.js'
import { GROUP_SERVER_JID, SERVER_JID, isServerJid } from '../dist/esm/services/iq.js'
import { createClient } from '../dist/esm/client/index.js'
import { generateX25519KeyPair } from '../dist/esm/kernel/session/index.js'
import { startFakeServer } from './helpers/fake-server.mjs'

const hex = (bytes) => Buffer.from(bytes).toString('hex')

test('HB-1035 add. 54: ping addressed to the server encodes byte-identical to the donor encoder output', () => {
	const ping = {
		tag: 'iq',
		attrs: { id: 'A1B2C3D4E5F60708', to: SERVER_JID, type: 'get', xmlns: 'w:p' },
		content: [{ tag: 'ping', attrs: {} }]
	}
	// 11 fa 00 03 = to: JID pair, empty user, server token 3
	// ('s.whatsapp.net'); addendum 14 pinned 11 03 here.
	assert.equal(hex(encodeNode(ping)), '00f80a1908fb08a1b2c3d4e5f60708110304291657f801f80156')
})

test('HB-1035 add. 32: the canonical server address spelling stays the bare domain', () => {
	assert.equal(SERVER_JID, 's.whatsapp.net')
	assert.equal(GROUP_SERVER_JID, 'g.us')
	assert.equal(isServerJid('s.whatsapp.net'), true)
	// The JID-pair spelling inbound stanzas decode to still binds.
	assert.equal(isServerJid('@s.whatsapp.net'), true)
	assert.equal(isServerJid('628123@s.whatsapp.net'), false)
})

test('HB-1035 add. 54: bare server addresses encode as their token; @ spellings keep the JID pair', () => {
	for (const [address, token, decoded, paired] of [
		['s.whatsapp.net', 3, 's.whatsapp.net', false],
		['@s.whatsapp.net', 3, '@s.whatsapp.net', true],
		['g.us', 28, 'g.us', false],
		['@g.us', 28, '@g.us', true]
	]) {
		const node = { tag: 'a', attrs: { zz: address } }
		const encoded = encodeNode(node)
		if (paired) {
			assert.ok(
				Buffer.from(encoded).indexOf(Buffer.from([250, 0, token])) >= 0,
				`${address} must carry the JID pair fa 00 ${token.toString(16)}`
			)
		} else {
			assert.ok(
				Buffer.from(encoded).indexOf(Buffer.from([250, 0, token])) < 0,
				`${address} must not carry the JID pair`
			)
		}
		assert.equal(decodeNode(encoded).attrs.zz, decoded, `${address} roundtrips in its donor spelling`)
	}
})

test('HB-1035 add. 32: only recorded server addresses take the server-address form', () => {
	assert.equal(parseServerAddress('@s.whatsapp.net'), 's.whatsapp.net')
	assert.equal(parseServerAddress('@g.us'), 'g.us')
	assert.equal(parseServerAddress('@evil.example'), undefined)
	assert.equal(parseServerAddress(' @s.whatsapp.net'), undefined)
	assert.equal(parseServerAddress('@s.whatsapp.net:1'), undefined)
	assert.equal(parseServerAddress('628123@s.whatsapp.net'), undefined)
	assert.equal(parseServerAddress('s.whatsapp.net'), undefined)
})

test('HB-1035 add. 14: identity parsing still rejects the empty user', () => {
	assert.equal(parseJid('@s.whatsapp.net'), undefined)
	assert.equal(parseJid('@g.us'), undefined)
})

test('HB-1035 add. 54: the client keepalive ping and passive iq address the server token form', async () => {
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
			me: { id: '6212345@s.whatsapp.net', name: 'Rig User' }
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
		// HB-1035 addendum 57: passive rides the sequential
		// establishment chain behind count + upload, so it can
		// land after the first keepalive ping under load.
		let passive
		while (Date.now() < deadline && !passive) {
			passive = rig.receivedNodes.find((node) => node.tag === 'iq' && node.attrs?.xmlns === 'passive')
			if (!passive) {
				await new Promise((resolve) => setTimeout(resolve, 5))
			}
		}

		assert.ok(passive, 'passive iq must reach the rig')
		assert.equal(passive.attrs.to, 's.whatsapp.net')
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})
