// fix2172 (HB-676 addendum 262): a lawful transport
// carrying a definitive refusal record (acknowledged:false
// or a non-empty error) from the transport factory was
// used anyway and the session registered over a transport
// its factory had refused. It now refuses with
// session/invalid-transport, like a shapeless answer.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { startFakeServer } from './helpers/fake-server.mjs'

import { createClient } from '../dist/esm/client/index.js'
import { generateX25519KeyPair } from '../dist/esm/kernel/session/index.js'
import { WsTransport } from '../dist/esm/kernel/transport/ws-transport.js'

const runConnect = async (makeTransport) => {
	const rig = await startFakeServer({
		script: (node) =>
			node.tag === 'iq' && node.attrs?.id
				? { tag: 'iq', attrs: { id: node.attrs.id, type: 'result', from: '@s.whatsapp.net' }, content: [] }
				: undefined
	})
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	const client = createClient({
		url: rig.url,
		certRootPublicKey: rig.rootPublicKey,
		certRootSerial: 0,
		reconnect: { enabled: false },
		fetchLatestVersion: async () => [2, 3000, 1056665813],
		keepAliveIntervalMs: 60_000,
		transportFactory: (url) => makeTransport(url),
		initialCreds: {
			identityKey: { public: identity.publicKey, private: identity.privateKey },
			noiseKey: { public: noise.publicKey, private: noise.privateKey },
			registrationId: 42,
			me: { id: '628111:3@s.whatsapp.net', name: 'Rig' }
		}
	})
	try {
		await client.connect()
		return { state: client.session.state() }
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
}

test('fix2172 control: a lawful factory transport registers', async () => {
	const { state } = await runConnect((url) => Object.assign(new WsTransport({ url }), { acknowledged: true, error: '' }))
	assert.equal(state, 'registered')
})

for (const [label, makeTransport] of [
	['transport+error', (url) => Object.assign(new WsTransport({ url }), { error: 'factory refused' })],
	['transport+acknowledged-false', (url) => Object.assign(new WsTransport({ url }), { acknowledged: false })],
	['error-only contrast', () => ({ error: 'factory refused' })]
]) {
	test(`fix2172: ${label} refuses invalid-transport`, async () => {
		await assert.rejects(runConnect(makeTransport), (err) => err.code === 'session/invalid-transport')
	})
}
