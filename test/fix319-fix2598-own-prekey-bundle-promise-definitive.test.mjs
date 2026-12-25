// fix2598 (HB-895 addendum 13): a lawful own pre-key bundle
// inside a Promise carrying a definitive field bound the
// registration payload and the handshake flight went out,
// because only the settled bundle was judged, never the
// Promise container adoption discards. The container now
// takes the same prekey-bundle-failed verdict as the
// error-only bundle, with no frame sent. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { createClient } from '../dist/esm/client/index.js'
import { generateX25519KeyPair } from '../dist/esm/kernel/session/index.js'
import { EngineSignalProvider } from '../dist/esm/signal/index.js'

const withKeepalive = async (body) => {
	const keepalive = setInterval(() => {}, 500)
	try {
		await body()
	} finally {
		clearInterval(keepalive)
	}
}

const unregisteredRaw = () => {
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	return {
		identityKey: { public: identity.publicKey, private: identity.privateKey },
		noiseKey: { public: noise.publicKey, private: noise.privateKey },
		registrationId: 4242
	}
}

const wrapProvider = (inner, ownPreKeyBundle) =>
	new Proxy(inner, {
		get(target, prop) {
			if (prop === 'ownPreKeyBundle') return ownPreKeyBundle
			const value = target[prop]
			return typeof value === 'function' ? value.bind(target) : value
		}
	})

const makeClient = async (answer) => {
	const rootPair = generateX25519KeyPair()
	const inner = new EngineSignalProvider()
	const bundle = await inner.ownPreKeyBundle({ oneTimeCount: 0 })
	const rig = { sends: 0 }
	const transport = {
		state: 'idle',
		async connect() {
			this.state = 'open'
		},
		send() {
			rig.sends += 1
			throw new Error('handshake flight reached the transport')
		},
		close() {
			this.state = 'closed'
		},
		dispose() {
			this.state = 'closed'
		},
		onData() {
			return () => {}
		},
		onClose() {
			return () => {}
		},
		onError() {
			return () => {}
		}
	}
	const client = createClient({
		url: 'ws://rig.invalid',
		certRootPublicKey: rootPair.publicKey,
		certRootSerial: 0,
		transportFactory: () => transport,
		reconnect: { enabled: false },
		initialCreds: unregisteredRaw(),
		signalProvider: wrapProvider(inner, () => answer(bundle))
	})
	return { client, rig }
}

const SPELLINGS = [
	['error', { error: 'bundle unavailable' }],
	['errors', { errors: [{ message: 'bundle unavailable' }] }],
	['acknowledged-false', { acknowledged: false }]
]
const definitivePromise = (value, fields) => Object.assign(Promise.resolve(value), fields)

for (const [label, fields] of SPELLINGS) {
	test(`fix2598: a bundle in a definitive ${label} Promise refuses prekey-bundle-failed, no frame sent`, async () => {
		await withKeepalive(async () => {
			const { client, rig } = await makeClient((bundle) => definitivePromise(bundle, fields))
			try {
				await assert.rejects(client.connect(), (err) => err?.code === 'session/prekey-bundle-failed')
				assert.equal(rig.sends, 0, 'no handshake flight was sent')
			} finally {
				await client.end().catch(() => {})
			}
		})
	})
}

test('fix2598 control: a plain Promise bundle proceeds to the handshake flight', async () => {
	await withKeepalive(async () => {
		const { client, rig } = await makeClient(async (bundle) => bundle)
		try {
			await assert.rejects(client.connect(), (err) => err?.code === 'session/handshake-send-failed')
			assert.equal(rig.sends, 1, 'the handshake flight was attempted')
		} finally {
			await client.end().catch(() => {})
		}
	})
})

test('fix2598 control: empty definitive fields on the Promise stay lawful', async () => {
	await withKeepalive(async () => {
		const { client, rig } = await makeClient((bundle) =>
			definitivePromise(bundle, { error: 0, errors: [], acknowledged: true })
		)
		try {
			await assert.rejects(client.connect(), (err) => err?.code === 'session/handshake-send-failed')
			assert.equal(rig.sends, 1, 'the handshake flight was attempted')
		} finally {
			await client.end().catch(() => {})
		}
	})
})

test('fix2598 control: an empty-string error on the Promise stays lawful', async () => {
	await withKeepalive(async () => {
		const { client, rig } = await makeClient((bundle) => definitivePromise(bundle, { error: '' }))
		try {
			await assert.rejects(client.connect(), (err) => err?.code === 'session/handshake-send-failed')
			assert.equal(rig.sends, 1, 'the handshake flight was attempted')
		} finally {
			await client.end().catch(() => {})
		}
	})
})

test('fix2598 contrast: an error-only bundle keeps prekey-bundle-failed, no frame sent', async () => {
	await withKeepalive(async () => {
		const { client, rig } = await makeClient(async () => ({ error: 'bundle unavailable' }))
		try {
			await assert.rejects(client.connect(), (err) => err?.code === 'session/prekey-bundle-failed')
			assert.equal(rig.sends, 0, 'no handshake flight was sent')
		} finally {
			await client.end().catch(() => {})
		}
	})
})
