// fix2583 (HB-1015 addendum 170): a lawful pairing-window
// snapshot inside a Promise carrying a definitive field was
// restored and the attempt ran, because only the settled
// answer was judged, never the Promise container adoption
// discards. The container now takes the same
// creds-load-failed verdict as the error-only record, before
// any transport is built. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { createClient } from '../dist/esm/client/index.js'
import { generateX25519KeyPair } from '../dist/esm/kernel/session/index.js'

const withKeepalive = async (body) => {
	const keepalive = setInterval(() => {}, 500)
	try {
		await body()
	} finally {
		clearInterval(keepalive)
	}
}

const registeredRaw = () => {
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	return {
		identityKey: { public: identity.publicKey, private: identity.privateKey },
		noiseKey: { public: noise.publicKey, private: noise.privateKey },
		registrationId: 4242,
		me: { id: '6212345@s.whatsapp.net', name: 'Rig User' }
	}
}

const makeClient = (loadPairingWindow) => {
	const rootPair = generateX25519KeyPair()
	let factoryCalls = 0
	const client = createClient({
		url: 'ws://rig.invalid',
		certRootPublicKey: rootPair.publicKey,
		certRootSerial: 0,
		transportFactory: () => {
			factoryCalls += 1
			throw new Error('transport factory reached')
		},
		reconnect: { enabled: false },
		initialCreds: registeredRaw(),
		credsStore: { load: async () => undefined, save: async () => {}, loadPairingWindow }
	})
	return { client, factoryCalls: () => factoryCalls }
}

const snapshot = () => ({ attempts: 1, windowStartedAt: Date.now() })

const SPELLINGS = [
	['error', { error: 'store unavailable' }],
	['errors', { errors: [{ message: 'store unavailable' }] }],
	['acknowledged-false', { acknowledged: false }]
]
const definitivePromise = (value, fields) => Object.assign(Promise.resolve(value), fields)

for (const [label, fields] of SPELLINGS) {
	test(`fix2583: a window snapshot in a definitive ${label} Promise refuses creds-load-failed, no transport`, async () => {
		await withKeepalive(async () => {
			const { client, factoryCalls } = makeClient(() => definitivePromise(snapshot(), fields))
			try {
				await assert.rejects(client.connect(), (err) => err?.code === 'session/creds-load-failed')
				assert.equal(factoryCalls(), 0, 'the transport was never built')
			} finally {
				await client.end().catch(() => {})
			}
		})
	})
}

test('fix2583 control: a plain Promise snapshot proceeds to transport', async () => {
	await withKeepalive(async () => {
		const { client, factoryCalls } = makeClient(async () => snapshot())
		try {
			await assert.rejects(client.connect(), (err) => err?.code !== 'session/creds-load-failed')
			assert.ok(factoryCalls() >= 1, 'the restored window reached the transport factory')
		} finally {
			await client.end().catch(() => {})
		}
	})
})

test('fix2583 control: empty definitive fields on the Promise stay lawful', async () => {
	await withKeepalive(async () => {
		const { client, factoryCalls } = makeClient(() =>
			definitivePromise(snapshot(), { error: 0, errors: [], acknowledged: true })
		)
		try {
			await assert.rejects(client.connect(), (err) => err?.code !== 'session/creds-load-failed')
			assert.ok(factoryCalls() >= 1, 'the restored window reached the transport factory')
		} finally {
			await client.end().catch(() => {})
		}
	})
})

test('fix2583 control: an empty-string error on the Promise stays lawful', async () => {
	await withKeepalive(async () => {
		const { client, factoryCalls } = makeClient(() => definitivePromise(snapshot(), { error: '' }))
		try {
			await assert.rejects(client.connect(), (err) => err?.code !== 'session/creds-load-failed')
			assert.ok(factoryCalls() >= 1, 'the restored window reached the transport factory')
		} finally {
			await client.end().catch(() => {})
		}
	})
})

test('fix2583 contrast: an error-only record keeps creds-load-failed', async () => {
	await withKeepalive(async () => {
		const { client, factoryCalls } = makeClient(async () => ({ error: 'store unavailable' }))
		try {
			await assert.rejects(client.connect(), (err) => err?.code === 'session/creds-load-failed')
			assert.equal(factoryCalls(), 0, 'the transport was never built')
		} finally {
			await client.end().catch(() => {})
		}
	})
})
