// fix2168 (HB-895 addendum 11): a lawful own pre-key bundle
// carrying a definitive refusal record (acknowledged:false
// or a non-empty error) on the bundle, its signed pre-key,
// or a one-time entry was snapshot and uploaded as if the
// provider had answered cleanly. It now refuses with
// session/prekey-bundle-failed and nothing is published.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { stubSignalProvider } from './helpers/signal-provider.mjs'
import { startFakeServer } from './helpers/fake-server.mjs'

import { createClient } from '../dist/esm/client/index.js'
import { generateX25519KeyPair } from '../dist/esm/kernel/session/index.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const settleUpload = async (events) => {
	const deadline = Date.now() + 3000
	while (events.length === 0 && Date.now() < deadline) {
		await sleep(10)
	}
	await sleep(30)
}

const encryptSetCount = (rig) =>
	rig.receivedNodes.filter((node) => node.tag === 'iq' && node.attrs?.xmlns === 'encrypt' && node.attrs?.type === 'set').length

const lawfulBundle = () => ({
	signedPreKey: {
		keyId: 1,
		keyPair: { publicKey: Buffer.alloc(32, 7), privateKey: Buffer.alloc(32, 9) },
		signature: Buffer.alloc(64, 3)
	},
	preKeys: [{ keyId: 2, keyPair: { publicKey: Buffer.alloc(32, 6), privateKey: Buffer.alloc(32, 8) } }],
	signedPreKeyChanged: false
})

const runRotation = async (makeBundle) => {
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
		signedPreKeyRotationMs: 3_600_000,
		initialCreds: {
			identityKey: { public: identity.publicKey, private: identity.privateKey },
			noiseKey: { public: noise.publicKey, private: noise.privateKey },
			registrationId: 42,
			me: { id: '628111:3@s.whatsapp.net', name: 'Rig' }
		},
		signalProvider: stubSignalProvider({
			ownPreKeyBundle: async () => makeBundle(),
			registrationId: async () => 42,
			identityKeyPair: async () => ({ publicKey: Buffer.alloc(32, 1), privateKey: Buffer.alloc(32, 2) })
		})
	})
	const events = []
	client.events.on('prekeys.upload', (payload) => events.push(payload))
	try {
		await client.connect()
		await settleUpload(events)
		events.length = 0
		rig.receivedNodes.length = 0
		await client.rotateSignedPreKey()
		return { events: [...events], encryptSets: encryptSetCount(rig) }
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
}

test('fix2168 control: a lawful bundle uploads and reports uploaded', async () => {
	const { events, encryptSets } = await runRotation(() => ({ ...lawfulBundle(), acknowledged: true, error: '' }))
	assert.equal(events.at(-1)?.status, 'uploaded')
	assert.equal(encryptSets, 1)
})

for (const [label, makeBundle] of [
	['bundle+error', () => ({ ...lawfulBundle(), error: 'provider read failed' })],
	['bundle+acknowledged-false', () => ({ ...lawfulBundle(), acknowledged: false })],
	['signedPreKey+error', () => {
		const bundle = lawfulBundle()
		bundle.signedPreKey = { ...bundle.signedPreKey, error: 'provider read failed' }
		return bundle
	}],
	['signedPreKey+acknowledged-false', () => {
		const bundle = lawfulBundle()
		bundle.signedPreKey = { ...bundle.signedPreKey, acknowledged: false }
		return bundle
	}],
	['entry+error', () => {
		const bundle = lawfulBundle()
		bundle.preKeys = [{ ...bundle.preKeys[0], error: 'provider read failed' }]
		return bundle
	}],
	['entry+acknowledged-false', () => {
		const bundle = lawfulBundle()
		bundle.preKeys = [{ ...bundle.preKeys[0], acknowledged: false }]
		return bundle
	}],
	['error-only contrast', () => ({ error: 'provider read failed' })]
]) {
	test(`fix2168: ${label} refuses prekey-bundle-failed, nothing published`, async () => {
		const { events, encryptSets } = await runRotation(makeBundle)
		assert.equal(events.at(-1)?.status, 'failed')
		assert.equal(events.at(-1)?.code, 'session/prekey-bundle-failed')
		assert.equal(encryptSets, 0)
	})
}
