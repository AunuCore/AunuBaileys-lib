// fix325-coord4-pair-success-wedge.test.mjs — batch
// 3.0.25 COORD4 item 299 (HB-609 addendum 95).
//
// Any iq carrying a pair-success child stopped the QR
// chain and erased the exhaustion witness — including a
// malformed one (wrong iq shape, no device-identity)
// that no host completion could ever land, wedging
// awaiting-scan forever. Only a completable pair-success
// stops the chain; a malformed one in an awaiting state
// ends the attempt observably.

import assert from 'node:assert/strict'
import test from 'node:test'

import { createClient } from '../dist/esm/client/index.js'
import { generateX25519KeyPair } from '../dist/esm/kernel/session/index.js'
import { startFakeServer } from './helpers/fake-server.mjs'

const replyIq = (node) => ({ tag: 'iq', attrs: { id: node.attrs.id, type: 'result', from: '@s.whatsapp.net' }, content: [] })

const pairDeviceStanza = (id, refs) => ({
	tag: 'iq',
	attrs: { from: '@s.whatsapp.net', type: 'set', id, xmlns: 'md' },
	content: [{ tag: 'pair-device', attrs: {}, content: refs.map((ref) => ({ tag: 'ref', attrs: {}, content: Buffer.from(ref, 'utf-8') })) }]
})

const waitFor = async (predicate, label, timeoutMs = 6000) => {
	const deadline = Date.now() + timeoutMs
	while (Date.now() < deadline) {
		if (predicate()) {
			return
		}

		await new Promise((resolve) => setTimeout(resolve, 5))
	}
	throw new Error(`timed out waiting for ${label}`)
}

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

const qrClient = async () => {
	const rig = await startFakeServer({ script: (node) => (node.tag === 'iq' && node.attrs?.id ? replyIq(node) : undefined) })
	const client = createClient({
		url: rig.url,
		certRootPublicKey: rig.rootPublicKey,
		certRootSerial: 0,
		qrTimeoutMs: 50,
		fetchLatestVersion: async () => [2, 3000, 1056665813],
		reconnect: { enabled: false }
	})
	const qrs = []
	client.events.on('qr', (payload) => qrs.push(payload.value))
	await client.connect()
	assert.equal(client.session.state(), 'awaiting-scan')
	return { rig, client, qrs }
}

test('item 299 / HB-609 add. 95: a malformed pair-success ends the attempt instead of wedging awaiting-scan', async () => {
	const { rig, client, qrs } = await qrClient()
	try {
		await pushNode(rig, pairDeviceStanza('Q1', ['r1', 'r2']))
		await waitFor(() => qrs.length >= 1, 'first qr')
		await pushNode(rig, {
			tag: 'iq',
			attrs: { from: '@s.whatsapp.net', type: 'result', id: 'PS1' },
			content: [{ tag: 'pair-success', attrs: {}, content: [] }]
		})
		await waitFor(
			() => rig.connections.at(-1).closed || client.session.state() !== 'awaiting-scan',
			'the attempt ends observably'
		)
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})

test('item 299 control: a completable pair-success stops the chain and completion registers', async () => {
	const { rig, client, qrs } = await qrClient()
	try {
		await pushNode(rig, pairDeviceStanza('Q1', ['r1', 'r2', 'r3']))
		await waitFor(() => qrs.length >= 1, 'first qr')
		await pushNode(rig, {
			tag: 'iq',
			attrs: { from: '@s.whatsapp.net', type: 'set', id: 'PS2', xmlns: 'md' },
			content: [
				{
					tag: 'pair-success',
					attrs: {},
					content: [{ tag: 'device-identity', attrs: {}, content: Buffer.alloc(32, 5) }]
				}
			]
		})
		const issued = qrs.length
		await new Promise((resolve) => setTimeout(resolve, 200))
		assert.equal(qrs.length, issued, 'the QR chain stopped for the completable pair-success')
		const identity = generateX25519KeyPair()
		const noise = generateX25519KeyPair()
		await client.completePairing({
			identityKey: { public: identity.publicKey, private: identity.privateKey },
			noiseKey: { public: noise.publicKey, private: noise.privateKey },
			registrationId: 4242,
			me: { id: '628111@s.whatsapp.net' }
		})
		assert.equal(client.session.state(), 'registered')
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})
