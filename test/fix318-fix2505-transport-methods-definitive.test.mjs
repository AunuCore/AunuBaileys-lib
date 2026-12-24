// fix2505 (HB-676 addendum 276): a lawful transport whose
// methods (connect/send/onData/close and the rest of the
// seven) carry definitive failure fields
// (acknowledged:false or a non-empty error/errors) was
// still registered — three handlers subscribed, connect
// called. The seven methods now take the judgement in
// hasTransportShape, so the factory answer refuses
// session/invalid-transport with zero handlers, like the
// error-only transport already did. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { createClient } from '../dist/esm/client/index.js'
import { generateX25519KeyPair } from '../dist/esm/kernel/session/index.js'

const withFields = (value, fields) => Object.assign(value, fields)

const TRANSPORT_METHODS = ['connect', 'send', 'close', 'dispose', 'onData', 'onClose', 'onError']

const runConnect = async (decorate) => {
	const counts = { handlers: 0, connectCalls: 0 }
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	const client = createClient({
		url: 'wss://example.invalid/ws',
		reconnect: { enabled: false },
		fetchLatestVersion: async () => [2, 3000, 1056665813],
		keepAliveIntervalMs: 60_000,
		transportFactory: () => {
			const transport = {
				connect: async () => {
					counts.connectCalls += 1
					throw new Error('offline control')
				},
				send: () => {},
				close: () => {},
				dispose: () => {},
				onData: () => { counts.handlers += 1; return () => {} },
				onClose: () => { counts.handlers += 1; return () => {} },
				onError: () => { counts.handlers += 1; return () => {} }
			}
			return decorate(transport)
		},
		initialCreds: {
			identityKey: { public: identity.publicKey, private: identity.privateKey },
			noiseKey: { public: noise.publicKey, private: noise.privateKey },
			registrationId: 42,
			me: { id: '628111:3@s.whatsapp.net', name: 'Rig' }
		}
	})
	let code
	try {
		await client.connect()
	} catch (err) {
		code = err.code
	} finally {
		await client.end().catch(() => {})
	}

	return { code, ...counts }
}

test('fix2505 control: a lawful transport registers 3 handlers and connects', async () => {
	assert.deepEqual(await runConnect((transport) => transport), {
		code: 'session/connect-failed',
		handlers: 3,
		connectCalls: 1
	})
})

for (const method of TRANSPORT_METHODS) {
	test(`fix2505: transport.${method} definitive refuses invalid-transport`, async () => {
		const result = await runConnect((transport) => {
			transport[method] = withFields(transport[method], { error: 'refused' })
			return transport
		})
		assert.deepEqual(result, { code: 'session/invalid-transport', handlers: 0, connectCalls: 0 })
	})
}

test('fix2505: transport.connect acknowledged-false refuses invalid-transport', async () => {
	const result = await runConnect((transport) => {
		transport.connect = withFields(transport.connect, { acknowledged: false })
		return transport
	})
	assert.deepEqual(result, { code: 'session/invalid-transport', handlers: 0, connectCalls: 0 })
})

test('fix2505 contrast: an error-only transport refuses invalid-transport', async () => {
	assert.deepEqual(await runConnect(() => ({ error: 'refused' })), {
		code: 'session/invalid-transport',
		handlers: 0,
		connectCalls: 0
	})
})
