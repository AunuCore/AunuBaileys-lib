// fix325-coord4-rollback-adv-mint.test.mjs — batch
// 3.0.25 COORD4 item 300 (HB-1050 addendum 4).
//
// Pairing-code rollback restored the whole pre-request
// snapshot: creds without an advSecretKey requested a
// code, the scan channel then minted and persisted adv A
// under an issued QR, and the pending code's cancel
// rolled the mint away — the scanned QR could never
// verify. Rollback keeps a live adv mint the snapshot
// lacks.

import assert from 'node:assert/strict'
import test from 'node:test'

import { createClient } from '../dist/esm/client/index.js'
import { MemoryCredsStore, generateX25519KeyPair } from '../dist/esm/kernel/session/index.js'
import { startFakeServer } from './helpers/fake-server.mjs'

const companionHelloReply = (node) => ({
	tag: 'iq',
	attrs: { id: node.attrs.id, type: 'result', from: '@s.whatsapp.net' },
	content: [
		{
			tag: 'link_code_companion_reg',
			attrs: { stage: 'companion_hello' },
			content: [{ tag: 'ref', attrs: {}, content: Buffer.from('ref-code-01', 'utf8') }]
		}
	]
})

const script = (node) => {
	if (node.tag !== 'iq' || !node.attrs?.id) {
		return undefined
	}

	const child = Array.isArray(node.content) ? node.content[0] : undefined
	if (child?.tag === 'link_code_companion_reg') {
		return companionHelloReply(node)
	}

	return { tag: 'iq', attrs: { id: node.attrs.id, type: 'result', from: '@s.whatsapp.net' }, content: [] }
}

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

const advOf = (qr) => qr.split('#')[1].split(',')[3]

test('item 300 / HB-1050 add. 4: cancelling the pending code keeps the persisted QR adv mint', async () => {
	const rig = await startFakeServer({ script })
	const store = new MemoryCredsStore()
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	const client = createClient({
		url: rig.url,
		certRootPublicKey: rig.rootPublicKey,
		certRootSerial: 0,
		credsStore: store,
		qrTimeoutMs: 50,
		initialCreds: {
			identityKey: { public: identity.publicKey, private: identity.privateKey },
			noiseKey: { public: noise.publicKey, private: noise.privateKey },
			registrationId: 4242
		},
		fetchLatestVersion: async () => [2, 3000, 1056665813],
		reconnect: { enabled: false }
	})
	const qrs = []
	client.events.on('qr', (payload) => qrs.push(payload.value))
	try {
		await client.connect()
		assert.equal(client.session.state(), 'awaiting-scan')
		const code = await client.requestPairingCode('628123456789', 'ABCD1234')
		assert.equal(code, 'ABCD1234')
		client.switchPairingChannel('scan')
		await pushNode(rig, pairDeviceStanza('Q1', ['r1']))
		await waitFor(() => qrs.length >= 1, 'qr issued')
		const storedBefore = await store.load()
		assert.ok(storedBefore?.advSecretKey, 'the QR adv mint persisted')
		assert.equal(Buffer.from(storedBefore.advSecretKey).toString('base64'), advOf(qrs[0]))
		assert.equal(await client.cancelPairingCode(), true)
		const storedAfter = await store.load()
		assert.ok(storedAfter?.advSecretKey, 'the mint survives the pairing-code rollback')
		assert.equal(Buffer.from(storedAfter.advSecretKey).toString('base64'), advOf(qrs[0]), 'the issued QR still verifies against live creds')
		assert.equal(storedAfter.pairingCode, undefined, 'the provisional code state rolled back')
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})
