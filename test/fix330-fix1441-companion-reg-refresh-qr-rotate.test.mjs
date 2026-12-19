// fix1441 (HB-721 addendum 11): the server retires the
// ADV secret behind the displayed QR with a
// companion-reg-refresh notification; v3 had no surface
// for it, so the client kept offering a QR built on the
// retired secret and pair-success never arrived. The
// client now rotates the secret, persists it, and
// re-renders the ref on display under the new secret —
// no ref consumed, no reissue budget spent. Registered
// sessions and malformed shapes are ignored.

import assert from 'node:assert/strict'
import test from 'node:test'

import { createClient } from '../dist/esm/client/index.js'
import { MemoryCredsStore, generateX25519KeyPair } from '../dist/esm/kernel/session/index.js'
import { startFakeServer } from './helpers/fake-server.mjs'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const waitFor = async (predicate, label, timeoutMs = 8000) => {
	const deadline = Date.now() + timeoutMs
	while (Date.now() < deadline) {
		if (predicate()) {
			return
		}

		await sleep(5)
	}

	throw new Error(`timed out waiting for ${label}`)
}

const replyIq = (node) => ({ tag: 'iq', attrs: { id: node.attrs.id, type: 'result', from: '@s.whatsapp.net' }, content: [] })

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

const refreshStanza = (childTag) => ({
	tag: 'notification',
	attrs: { type: 'companion_reg_refresh', from: '@s.whatsapp.net', id: `refresh-${childTag ?? 'none'}` },
	content: childTag ? [{ tag: childTag, attrs: {} }] : []
})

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

			await sleep(20)
		}
	}
}

const segmentsOf = (qr) => qr.value.split('#')[1].split(',')
const refOf = (qr) => segmentsOf(qr)[0]
const secretOf = (qr) => segmentsOf(qr)[3]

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

test('fix1441: a companion-reg-refresh rotates the secret and re-renders the displayed ref', async () => {
	const rig = await startFakeServer({
		script: (node) => (node.tag === 'iq' && node.attrs?.id ? replyIq(node) : undefined)
	})
	const store = new MemoryCredsStore()
	const client = createClient({
		url: rig.url,
		certRootPublicKey: rig.rootPublicKey,
		certRootSerial: 0,
		credsStore: store,
		qrTimeoutMs: 400,
		reconnect: { enabled: false }
	})
	const qrs = []
	client.events.on('qr', (payload) => qrs.push(payload))
	try {
		await client.connect()
		await pushNode(rig, pairDeviceStanza('pd-1', ['ref-one', 'ref-two']))
		await waitFor(() => qrs.length >= 1, 'first QR')
		assert.equal(refOf(qrs[0]), 'ref-one')

		// A refresh without a recorded child is malformed
		// and ignored: no rotation, no re-render.
		await pushNode(rig, refreshStanza(undefined))
		await sleep(150)
		assert.equal(qrs.length, 1, 'a childless refresh re-renders nothing')

		await pushNode(rig, refreshStanza('companion_reg_refresh'))
		await waitFor(() => qrs.length >= 2, 're-rendered QR')
		assert.equal(refOf(qrs[1]), 'ref-one', 'the displayed ref is re-rendered, not consumed')
		assert.notEqual(secretOf(qrs[1]), secretOf(qrs[0]), 'the re-render carries the rotated secret')
		assert.equal(qrs[1].expiresAt, qrs[0].expiresAt, 'the rotation deadline is untouched')

		const stored = await store.load()
		assert.equal(
			Buffer.from(stored.advSecretKey).toString('base64'),
			secretOf(qrs[1]),
			'the rotated secret is the persisted one'
		)

		// The rotate-qr child shape rotates too, and
		// re-renders spend no reissue budget: the chain
		// still rotates to the queued ref on its timer.
		await pushNode(rig, refreshStanza('pair-device-rotate-qr'))
		await waitFor(() => qrs.length >= 3, 'second re-render')
		assert.equal(refOf(qrs[2]), 'ref-one')
		assert.notEqual(secretOf(qrs[2]), secretOf(qrs[1]))

		await waitFor(() => qrs.some((qr) => refOf(qr) === 'ref-two'), 'rotation to the queued ref')
		const rotated = qrs.find((qr) => refOf(qr) === 'ref-two')
		assert.equal(secretOf(rotated), secretOf(qrs[2]), 'the queued ref renders under the rotated secret')
		assert.equal(client.session.state(), 'awaiting-scan')
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})

test('fix1441 control: a registered session ignores the refresh', async () => {
	const rig = await startFakeServer({
		script: (node) => (node.tag === 'iq' && node.attrs?.id ? replyIq(node) : undefined)
	})
	const store = new MemoryCredsStore()
	const client = createClient({
		url: rig.url,
		certRootPublicKey: rig.rootPublicKey,
		certRootSerial: 0,
		credsStore: store,
		initialCreds: registeredCreds(),
		reconnect: { enabled: false }
	})
	const qrs = []
	client.events.on('qr', (payload) => qrs.push(payload))
	try {
		await client.connect()
		assert.equal(client.session.state(), 'registered')
		const before = await store.load()
		await pushNode(rig, refreshStanza('companion_reg_refresh'))
		await sleep(250)
		assert.equal(qrs.length, 0, 'no QR surface exists on a registered session')
		const after = await store.load()
		assert.deepEqual(after?.advSecretKey, before?.advSecretKey, 'the secret is not rotated')
		assert.equal(client.session.state(), 'registered')
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})
