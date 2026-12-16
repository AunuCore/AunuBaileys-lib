// fix325-coord4-reset-pending.test.mjs — batch 3.0.25
// COORD4 item 301 (HB-721 addendum 7).
//
// resetPairing() left a pending pairing-code (and its
// expiry timer + rollback snapshot) alive across the
// reset: the old timer later rolled the reset attempt's
// snapshot over the new attempt, and a fresh code
// request met the dead attempt's pending conflict.
// Reset cancels the pending code as part of the reset.

import assert from 'node:assert/strict'
import test from 'node:test'

import { createClient } from '../dist/esm/client/index.js'
import { MemoryCredsStore, generateX25519KeyPair } from '../dist/esm/kernel/session/index.js'
import { startFakeServer } from './helpers/fake-server.mjs'

const script = (node) => {
	if (node.tag !== 'iq' || !node.attrs?.id) {
		return undefined
	}

	const child = Array.isArray(node.content) ? node.content[0] : undefined
	if (child?.tag === 'link_code_companion_reg') {
		return {
			tag: 'iq',
			attrs: { id: node.attrs.id, type: 'result', from: '@s.whatsapp.net' },
			content: [
				{
					tag: 'link_code_companion_reg',
					attrs: { stage: 'companion_hello' },
					content: [{ tag: 'ref', attrs: {}, content: Buffer.from('ref-code-01', 'utf8') }]
				}
			]
		}
	}

	return { tag: 'iq', attrs: { id: node.attrs.id, type: 'result', from: '@s.whatsapp.net' }, content: [] }
}

const waitFor = async (predicate, label, timeoutMs = 8000) => {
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

test('item 301 / HB-721 add. 7: resetPairing cancels the pending code of the failed attempt', async () => {
	const rig = await startFakeServer({ script })
	const store = new MemoryCredsStore()
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	const client = createClient({
		url: rig.url,
		certRootPublicKey: rig.rootPublicKey,
		certRootSerial: 0,
		credsStore: store,
		initialCreds: {
			identityKey: { public: identity.publicKey, private: identity.privateKey },
			noiseKey: { public: noise.publicKey, private: noise.privateKey },
			registrationId: 4242
		},
		fetchLatestVersion: async () => [2, 3000, 1056665813],
		reconnect: { enabled: false }
	})
	try {
		await client.connect()
		const code = await client.requestPairingCode('628123456789', 'ABCD1234')
		assert.equal(code, 'ABCD1234')
		await pushNode(rig, { tag: 'failure', attrs: { from: '@s.whatsapp.net', reason: '401' }, content: [] })
		await waitFor(() => client.session.state() === 'failed', 'the attempt fails')
		client.resetPairing()
		assert.equal(client.session.state(), 'idle')
		assert.equal(await client.cancelPairingCode(), false, 'no pending code survives the reset')
		const deadline = Date.now() + 5000
		let stored = await store.load()
		while (stored?.pairingCode !== undefined && Date.now() < deadline) {
			await new Promise((resolve) => setTimeout(resolve, 10))
			stored = await store.load()
		}

		assert.equal(stored?.pairingCode, undefined, 'the reset rolled the provisional set back')
		await client.connect()
		// The new attempt resumes on the code channel the
		// failed attempt was using (pairingMode persists).
		assert.equal(client.session.state(), 'awaiting-code')
		const next = await client.requestPairingCode('628123456789', 'WXYZ5678')
		assert.equal(next, 'WXYZ5678', 'the new attempt requests a code without the dead pending conflict')
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})
