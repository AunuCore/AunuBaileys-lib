// HB-1035 addendum 14, facet 6: server `to` encoding.
//
// The dive byte-compared the healthy flight's keepalive ping
// with this tree's: healthy `00 f8 0a 19 08 fc16<id> 11 03 04
// 29 16 57 f8 01 f8 01 56` (to = dictionary token 3, attributes
// id,to,type,xmlns), v3 `00 f8 0a 19 11 fa 00 03 04 29 16 57 08
// fc16<id> f8 01 f8 01 56` (to = JID pair, id last). This test
// byte-compares the ping frame the REAL client emits — raw
// decrypted frame bytes from the rig, never a hand-built node —
// against the healthy template with the client's own id
// substituted, and proves response binding still resolves the
// housekeeping queries (the rig answers from the JID-pair
// spelling, binding strips '@' on both sides).
//
// Batch 3.0.25 amendment (HB-1035 addendum 32): the bare
// server address now encodes as the donor JID pair with an
// empty user (`fa 00 03`) — diag. 11 proved the server
// accepts the form without regression (syncd resolved,
// offline batch delivered); addendum 38 refuted it as the
// ping discriminator, so it lands as donor alignment. The
// decoded `to` therefore reads '@s.whatsapp.net'.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createClient } from '../dist/esm/client/index.js'
import { generateX25519KeyPair } from '../dist/esm/kernel/session/crypto.js'
import { startFakeServer } from './helpers/fake-server.mjs'

const waitFor = async (predicate, label, timeoutMs = 30_000) => {
	const deadline = Date.now() + timeoutMs
	for (;;) {
		if (predicate()) {
			return
		}

		if (Date.now() > deadline) {
			throw new Error(`timed out waiting for ${label}`)
		}

		await new Promise((resolve) => setTimeout(resolve, 15))
	}
}

const rawPair = () => {
	const pair = generateX25519KeyPair()
	return { public: pair.publicKey, private: pair.privateKey }
}

test('HB-1035 add. 14: the real client ping frame is byte-identical to the healthy template', async () => {
	const rig = await startFakeServer({
		script: (node) => {
			if (node.tag === 'iq' && node.attrs?.id) {
				const first = Array.isArray(node.content) ? node.content[0] : undefined
				const content =
					first?.tag === 'digest'
						? [{ tag: 'digest', attrs: {}, content: Buffer.alloc(32, 7) }]
						: first?.tag === 'count'
							? [{ tag: 'count', attrs: { value: '50' } }]
							: first?.tag === 'props'
								? [{ tag: 'props', attrs: { hash: 'hash-1' } }]
								: []
				// Answer from the JID-pair spelling: binding must
				// strip '@' on both sides and still resolve.
				return { tag: 'iq', attrs: { id: node.attrs.id, type: 'result', from: '@s.whatsapp.net' }, content }
			}

			return undefined
		}
	})
	const client = createClient({
		url: rig.url,
		certRootPublicKey: rig.rootPublicKey,
		certRootSerial: 0,
		initialCreds: {
			identityKey: rawPair(),
			noiseKey: rawPair(),
			registrationId: 4242,
			me: { id: '6212345@s.whatsapp.net', name: 'Rig User' }
		},
		keepAliveIntervalMs: 250,
		reconnect: { enabled: false }
	})
	try {
		await client.connect()
		assert.equal(client.session.state(), 'registered')
		// HB-1035 add. 22: the housekeeping queries this test
		// binds launch behind the server success stanza.
		await waitFor(() => rig.clientPayloads.length >= 1, 'rig handshake finished')
		rig.sendNode({ tag: 'success', attrs: { t: '1700000000' }, content: [] })
		const isPing = (node) =>
			node.tag === 'iq' && node.attrs?.xmlns === 'w:p' && Array.isArray(node.content) && node.content[0]?.tag === 'ping'
		await waitFor(() => rig.receivedNodes.some(isPing), 'keepalive ping')
		const index = rig.receivedNodes.findIndex(isPing)
		const ping = rig.receivedNodes[index]
		const frame = rig.receivedFrames[index]
		assert.ok(frame, 'the rig recorded the raw ping frame')
		assert.equal(ping.attrs.to, '@s.whatsapp.net', 'the decoded ping addresses the JID-pair server')
		// Donor template (add. 32): 00 f8 0a 19 | 08 fc16 <id> |
		// 11 fa 00 03 | 04 29 | 16 57 | f8 01 | f8 01 56. The
		// client id is 'v3q-' + 18 hex chars (22 bytes,
		// BINARY_8 form fc 16).
		const id = ping.attrs.id
		assert.match(id, /^v3q-[0-9a-f]{18}$/, 'the ping carries a generated client id')
		const expected = Buffer.concat([
			Buffer.from([0x00, 0xf8, 0x0a, 0x19, 0x08, 0xfc, 0x16]),
			Buffer.from(id, 'utf8'),
			Buffer.from([0x11, 0xfa, 0x00, 0x03, 0x04, 0x29, 0x16, 0x57, 0xf8, 0x01, 0xf8, 0x01, 0x56])
		])
		assert.deepEqual(Buffer.from(frame), expected, 'ping frame matches the healthy byte template')
		// Housekeeping resolved through the same binding: the
		// props hash persisted, so props answered and bound.
		await waitFor(() => client.creds().lastPropHash === 'hash-1', 'props hash persisted')
		const passive = rig.receivedNodes.find((node) => node.tag === 'iq' && node.attrs?.xmlns === 'passive')
		assert.ok(passive, 'passive iq reached the rig')
		assert.equal(passive.attrs.to, '@s.whatsapp.net')
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})
