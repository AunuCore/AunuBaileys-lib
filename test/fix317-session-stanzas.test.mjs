// fix317-session-stanzas.test.mjs — HB-1026 regression tests.
//
// The client announced `open` right after the handshake and had no
// internal handler for the server session stanzas: the pair-device
// iq went unanswered (no QR was ever issued), failure/stream:error
// refusals were swallowed, and the server closed the idle session
// on its own timer (~30s pairing, ~55s registered). The client now
// answers pair-device and cycles its refs as QR challenges, closes
// structured on failure/stream:error, records the success LID, and
// runs the recorded post-login housekeeping (unified session,
// passive active, presence available, key-bundle digest) with the
// recorded pre-key upload shape. Fully offline against the
// fake-server rig.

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

const replyIq = (node, content = []) => ({
	tag: 'iq',
	attrs: { id: node.attrs.id, type: 'result', from: '@s.whatsapp.net' },
	content
})

const pairDeviceStanza = (id, refs) => ({
	tag: 'iq',
	attrs: { from: '@s.whatsapp.net', type: 'set', id, xmlns: 'md' },
	content: [
		{
			tag: 'pair-device',
			attrs: {},
			content: refs.map((ref) => ({ tag: 'ref', attrs: {}, content: Buffer.from(ref, 'utf-8') }))
		}
	]
})

// Push a stanza from the rig, retrying while its cipher is still
// being installed after the client finish flight.
const pushNode = async (rig, node) => {
	const deadline = Date.now() + 5000
	for (;;) {
		try {
			rig.connections.at(-1).sendNode(node)
			return
		} catch (err) {
			if (Date.now() > deadline) {
				throw err
			}

			await new Promise((resolve) => setTimeout(resolve, 20))
		}
	}
}

test('HB-1026: pair-device is answered with iq result and its refs cycle as QR challenges', async () => {
	const rig = await startFakeServer({
		script: (node) => (node.tag === 'iq' && node.attrs?.id ? replyIq(node) : undefined)
	})
	const client = createClient({
		url: rig.url,
		certRootPublicKey: rig.rootPublicKey,
		certRootSerial: 0,
		qrTimeoutMs: 60,
		reconnect: { enabled: false }
	})
	const qrs = []
	client.events.on('qr', (payload) => qrs.push(payload))
	try {
		await client.connect()
		assert.equal(client.session.state(), 'awaiting-scan')
		await pushNode(rig, pairDeviceStanza('1352636243', ['ref-one', 'ref-two']))
		await waitFor(
			() =>
				rig.receivedNodes.some(
					(node) => node.tag === 'iq' && node.attrs?.type === 'result' && node.attrs?.id === '1352636243'
				),
			'pair-device iq result'
		)
		const result = rig.receivedNodes.find((node) => node.attrs?.id === '1352636243')
		// HB-1035 addendum 32: the pair-device result is addressed
		// to the server JID-pair form, like every other server iq.
		assert.equal(result.attrs.to, '@s.whatsapp.net')
		await waitFor(() => qrs.length >= 2, 'two QR rotations')
		assert.ok(qrs[0].value.startsWith('https://wa.me/settings/linked_devices#ref-one,'))
		assert.ok(qrs[1].value.startsWith('https://wa.me/settings/linked_devices#ref-two,'))
		const segments = qrs[0].value.split('#')[1].split(',')
		assert.equal(segments.length, 5)
		assert.equal(Buffer.from(segments[1], 'base64').length, 32)
		assert.equal(Buffer.from(segments[2], 'base64').length, 32)
		assert.equal(Buffer.from(segments[3], 'base64').length, 32)
		assert.equal(segments[4], '1')
		assert.ok(typeof qrs[0].expiresAt === 'number' && qrs[0].expiresAt > 0)
		// A duplicate pair-device appends refs instead of starting a
		// second chain: the appended ref is issued next, in order.
		await pushNode(rig, pairDeviceStanza('1352636244', ['ref-three']))
		await waitFor(() => qrs.length >= 3, 'appended QR ref')
		assert.ok(qrs[2].value.includes('#ref-three,'))
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})

test('HB-1026: exhausted QR refs close structured instead of hanging idle', async () => {
	const rig = await startFakeServer({
		script: (node) => (node.tag === 'iq' && node.attrs?.id ? replyIq(node) : undefined)
	})
	const client = createClient({
		url: rig.url,
		certRootPublicKey: rig.rootPublicKey,
		certRootSerial: 0,
		qrTimeoutMs: 50,
		reconnect: { enabled: false }
	})
	try {
		await client.connect()
		const closed = new Promise((resolve) => client.events.on('close', resolve))
		await pushNode(rig, pairDeviceStanza('99', ['only-ref']))
		const info = await Promise.race([
			closed,
			new Promise((_, reject) => setTimeout(() => reject(new Error('exhaustion close never fired')), 5000))
		])
		assert.equal(info.unexpected, true)
		assert.equal(info.code, 408)
		assert.equal(info.reason, 'qr-refs-exhausted')
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})

test('HB-1026: failure stanza closes with the server code visible to the host', async () => {
	const rig = await startFakeServer({
		script: (node) => (node.tag === 'iq' && node.attrs?.id ? replyIq(node) : undefined)
	})
	const client = createClient({
		url: rig.url,
		certRootPublicKey: rig.rootPublicKey,
		certRootSerial: 0,
		initialCreds: registeredCreds(),
		reconnect: { enabled: false }
	})
	try {
		await client.connect()
		assert.equal(client.session.state(), 'registered')
		const closed = new Promise((resolve) => client.events.on('close', resolve))
		await pushNode(rig, { tag: 'failure', attrs: { reason: '401' } })
		const info = await Promise.race([
			closed,
			new Promise((_, reject) => setTimeout(() => reject(new Error('failure close never fired')), 5000))
		])
		assert.equal(info.unexpected, true)
		assert.equal(info.code, 401)
		assert.equal(info.reason, 'connection-failure-401')
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})

test('HB-1026: stream:error closes structured with the reason child named', async () => {
	const rig = await startFakeServer({
		script: (node) => (node.tag === 'iq' && node.attrs?.id ? replyIq(node) : undefined)
	})
	const client = createClient({
		url: rig.url,
		certRootPublicKey: rig.rootPublicKey,
		certRootSerial: 0,
		initialCreds: registeredCreds(),
		reconnect: { enabled: false }
	})
	try {
		await client.connect()
		const closed = new Promise((resolve) => client.events.on('close', resolve))
		await pushNode(rig, {
			tag: 'stream:error',
			attrs: { code: '515' },
			content: [{ tag: 'restart-required', attrs: {} }]
		})
		const info = await Promise.race([
			closed,
			new Promise((_, reject) => setTimeout(() => reject(new Error('stream-error close never fired')), 5000))
		])
		assert.equal(info.unexpected, true)
		assert.equal(info.code, 515)
		assert.equal(info.reason, 'stream-error-restart-required')
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})

test('HB-1026: registered housekeeping sends unified session, passive, presence and digest; success records the LID', async () => {
	const rig = await startFakeServer({
		script: (node) => {
			if (node.tag !== 'iq' || !node.attrs?.id) {
				return undefined
			}

			const child = Array.isArray(node.content) ? node.content[0]?.tag : undefined
			if (child === 'digest') {
				return replyIq(node, [{ tag: 'digest', attrs: {}, content: Buffer.alloc(32, 7) }])
			}

			if (child === 'count') {
				return replyIq(node, [{ tag: 'count', attrs: { value: '50' } }])
			}

			return replyIq(node)
		}
	})
	const client = createClient({
		url: rig.url,
		certRootPublicKey: rig.rootPublicKey,
		certRootSerial: 0,
		initialCreds: registeredCreds(),
		reconnect: { enabled: false }
	})
	try {
		await client.connect()
		assert.equal(client.session.state(), 'registered')
		// HB-1035 add. 22: housekeeping launches behind the
		// server success stanza.
		await pushNode(rig, { tag: 'success', attrs: { t: '1700000000' }, content: [] })
		await waitFor(
			() =>
				rig.receivedNodes.some(
					(node) =>
						node.tag === 'ib' &&
						Array.isArray(node.content) &&
						node.content[0]?.tag === 'unified_session' &&
						/^\d+$/.test(node.content[0].attrs?.id ?? '')
				),
			'unified session stanza'
		)
		await waitFor(
			() =>
				rig.receivedNodes.some(
					(node) => node.tag === 'iq' && node.attrs?.xmlns === 'passive' && node.content?.[0]?.tag === 'active'
				),
			'passive active iq'
		)
		await waitFor(
			() =>
				rig.receivedNodes.some(
					(node) => node.tag === 'presence' && node.attrs?.type === 'available' && node.attrs?.name === 'Rig User'
				),
			'presence available'
		)
		await waitFor(
			() =>
				rig.receivedNodes.some(
					(node) =>
						node.tag === 'iq' &&
						node.attrs?.xmlns === 'encrypt' &&
						node.attrs?.type === 'get' &&
						node.content?.[0]?.tag === 'digest'
				),
			'key-bundle digest query'
		)
		await pushNode(rig, { tag: 'success', attrs: { lid: '999888@lid', t: '1765000000' } })
		await waitFor(
			() => client.session.identity.lidFor('6212345@s.whatsapp.net') === '999888@lid',
			'success LID recorded'
		)
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})

test('HB-1026: pre-key upload uses the recorded sibling shape with raw key values', async () => {
	const rig = await startFakeServer({
		script: (node) => {
			if (node.tag !== 'iq' || !node.attrs?.id) {
				return undefined
			}

			const child = Array.isArray(node.content) ? node.content[0]?.tag : undefined
			if (child === 'digest') {
				return replyIq(node, [{ tag: 'digest', attrs: {}, content: Buffer.alloc(32, 7) }])
			}

			if (child === 'count') {
				return replyIq(node, [{ tag: 'count', attrs: { value: '0' } }])
			}

			return replyIq(node)
		}
	})
	const client = createClient({
		url: rig.url,
		certRootPublicKey: rig.rootPublicKey,
		certRootSerial: 0,
		initialCreds: registeredCreds(),
		reconnect: { enabled: false }
	})
	const uploads = []
	client.events.on('prekeys.upload', (payload) => uploads.push(payload))
	try {
		await client.connect()
		await pushNode(rig, { tag: 'success', attrs: { t: '1700000000' }, content: [] })
		// Connect + digest + bundle generation legitimately
		// take seconds under load; the wait only bounds a
		// wedged flow.
		await waitFor(() => uploads.some((payload) => payload.status === 'uploaded'), 'bundle uploaded', 30000)
		const stanza = rig.receivedNodes.find(
			(node) =>
				node.tag === 'iq' &&
				node.attrs?.xmlns === 'encrypt' &&
				node.attrs?.type === 'set' &&
				Array.isArray(node.content) &&
				node.content.some((child) => child.tag === 'registration')
		)
		assert.ok(stanza, 'upload stanza sent')
		assert.deepEqual(
			stanza.content.map((child) => child.tag),
			['registration', 'type', 'identity', 'list', 'skey']
		)
		const [, type, identity, list, skey] = stanza.content
		assert.deepEqual(Buffer.from(type.content), Buffer.from([5]))
		assert.equal(identity.content.length, 32)
		assert.ok(list.content.length > 0)
		for (const entry of list.content) {
			assert.equal(entry.tag, 'key')
			assert.deepEqual(
				entry.content.map((child) => child.tag),
				['id', 'value']
			)
			assert.equal(entry.content[1].content.length, 32)
		}

		assert.deepEqual(
			skey.content.map((child) => child.tag),
			['id', 'value', 'signature']
		)
		assert.equal(skey.content[1].content.length, 32)
		assert.equal(skey.content[2].content.length, 64)
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})
