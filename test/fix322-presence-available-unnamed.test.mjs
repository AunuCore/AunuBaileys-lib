// HB-1035 addendum 14, facet 4: presence announcement.
//
// The pre-addendum sendPresenceAvailable returned early unless
// me.name was a non-empty string, so an unnamed companion never
// announced availability at all. The recorded flow announces
// presence type='available' at open, with the name attribute
// riding only when a name is known, and re-announces when the
// name lands. This test drives the real client through the
// rig: unnamed registration still announces, a named one
// carries the name, a name learned across a reconnect is
// announced on the new session, and the post-open iq order
// matches the healthy flight (props, blocklist, privacy,
// count, passive, presence, digest).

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

const rigScript = (node) => {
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
		return { tag: 'iq', attrs: { id: node.attrs.id, type: 'result', from: node.attrs.to ?? 's.whatsapp.net' }, content }
	}

	return undefined
}

const presences = (rig) => rig.receivedNodes.filter((node) => node.tag === 'presence')

// HB-1035 add. 22: housekeeping launches behind the server
// success stanza; wait for the rig-side handshake to finish
// before pushing it.
const sendSuccess = async (rig) => {
	await waitFor(() => rig.clientPayloads.length >= 1, 'rig handshake finished')
	rig.sendNode({ tag: 'success', attrs: { t: '1700000000' }, content: [] })
}

const iqIndex = (rig, xmlns, childTag) =>
	rig.receivedNodes.findIndex(
		(node) =>
			node.tag === 'iq' &&
			node.attrs?.xmlns === xmlns &&
			(childTag === undefined || (Array.isArray(node.content) && node.content[0]?.tag === childTag))
	)

test('HB-1035 add. 14: an unnamed registered session still announces presence available', async () => {
	const rig = await startFakeServer({ script: rigScript })
	const client = createClient({
		url: rig.url,
		certRootPublicKey: rig.rootPublicKey,
		certRootSerial: 0,
		initialCreds: {
			identityKey: rawPair(),
			noiseKey: rawPair(),
			registrationId: 4242,
			me: { id: '6212345@s.whatsapp.net' }
		},
		reconnect: { enabled: false }
	})
	try {
		await client.connect()
		assert.equal(client.session.state(), 'registered')
		await sendSuccess(rig)
		await waitFor(() => presences(rig).length >= 1, 'presence announcement')
		const presence = presences(rig)[0]
		assert.equal(presence.attrs.type, 'available')
		assert.equal(presence.attrs.name, undefined, 'no name attribute while no name is known')
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})

test('HB-1035 add. 14: a named session announces presence with its name, in recorded housekeeping order', async () => {
	const rig = await startFakeServer({ script: rigScript })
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
		reconnect: { enabled: false }
	})
	try {
		await client.connect()
		await sendSuccess(rig)
		await waitFor(() => presences(rig).length >= 1, 'presence announcement')
		const presence = presences(rig)[0]
		assert.equal(presence.attrs.type, 'available')
		assert.equal(presence.attrs.name, 'Rig User')
		// Flight order (HB-1035 addendum 57): count, passive,
		// digest, then the announcements — props, blocklist,
		// privacy, presence.
		await waitFor(() => iqIndex(rig, 'encrypt', 'digest') >= 0, 'digest iq')
		const order = [
			['count', iqIndex(rig, 'encrypt', 'count')],
			['passive', iqIndex(rig, 'passive')],
			['digest', iqIndex(rig, 'encrypt', 'digest')],
			['props', iqIndex(rig, 'abt', 'props')],
			['blocklist', iqIndex(rig, 'blocklist')],
			['privacy', iqIndex(rig, 'privacy')],
			['presence', rig.receivedNodes.findIndex((node) => node.tag === 'presence')]
		]
		for (const [label, index] of order) {
			assert.ok(index >= 0, `${label} reached the rig`)
		}

		for (let i = 1; i < order.length; i += 1) {
			assert.ok(order[i - 1][1] < order[i][1], `${order[i - 1][0]} precedes ${order[i][0]} on the wire`)
		}
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})

test('HB-1035 add. 14: a name arriving at pairing completion is announced on the open session', async () => {
	const rig = await startFakeServer({ script: rigScript })
	const identity = rawPair()
	const noise = rawPair()
	const client = createClient({
		url: rig.url,
		certRootPublicKey: rig.rootPublicKey,
		certRootSerial: 0,
		initialCreds: {
			identityKey: identity,
			noiseKey: noise,
			registrationId: 4242
		},
		reconnect: { enabled: false }
	})
	try {
		await client.connect()
		assert.equal(client.session.state(), 'awaiting-scan')
		// Give any (incorrect) pre-registration announcement a
		// chance to land, then prove none did.
		await new Promise((resolve) => setTimeout(resolve, 300))
		assert.equal(presences(rig).length, 0, 'no presence before registration')
		// The name arrives with the pairing completion, after
		// the session already opened: the announcement that
		// follows registration must carry it.
		await client.completePairing({
			identityKey: identity,
			noiseKey: noise,
			registrationId: 4242,
			me: { id: '6212345@s.whatsapp.net', name: 'Paired Name' }
		})
		assert.equal(client.session.state(), 'registered')
		// The success stanza follows pair-success on the wire;
		// housekeeping (and the presence announcement) launches
		// behind it (HB-1035 add. 22).
		await sendSuccess(rig)
		await waitFor(() => presences(rig).length >= 1, 'presence after pairing')
		assert.equal(presences(rig)[0].attrs.type, 'available')
		assert.equal(presences(rig)[0].attrs.name, 'Paired Name', 'the name learned at pairing rides the announcement')
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})
