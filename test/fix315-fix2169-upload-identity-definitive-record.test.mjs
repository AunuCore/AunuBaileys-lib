// fix2169 (HB-895 addendum 12): a lawful identity key pair
// carrying a definitive refusal record (acknowledged:false
// or a non-empty error) was encoded into the pre-key upload
// iq and reported uploaded. It now refuses with
// session/prekey-bundle-failed before anything is encoded.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { stubSignalProvider } from './helpers/signal-provider.mjs'
import { startFakeServer } from './helpers/fake-server.mjs'

import { createClient } from '../dist/esm/client/index.js'
import { generateX25519KeyPair } from '../dist/esm/kernel/session/index.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const settleUpload = async (events) => {
	const deadline = Date.now() + 10000
	while (events.length === 0 && Date.now() < deadline) {
		await sleep(10)
	}
	// Wait for quiescence so a slow initial upload cannot land
	// after the counters are cleared and inflate the rotation
	// count under suite load.
	let seen = events.length
	for (;;) {
		await sleep(150)
		if (events.length === seen) {
			break
		}
		seen = events.length
	}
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

const runRotation = async (makeIdentity) => {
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
			ownPreKeyBundle: async () => lawfulBundle(),
			registrationId: async () => 42,
			identityKeyPair: async () => makeIdentity()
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

const lawfulIdentity = () => ({ publicKey: Buffer.alloc(32, 1), privateKey: Buffer.alloc(32, 2) })

test('fix2169 control: a lawful identity uploads and reports uploaded', async () => {
	const { events, encryptSets } = await runRotation(() => ({ ...lawfulIdentity(), acknowledged: true, error: '' }))
	assert.equal(events.at(-1)?.status, 'uploaded')
	assert.equal(encryptSets, 1)
})

for (const [label, makeIdentity] of [
	['identity+error', () => ({ ...lawfulIdentity(), error: 'provider read failed' })],
	['identity+acknowledged-false', () => ({ ...lawfulIdentity(), acknowledged: false })],
	['error-only contrast', () => ({ error: 'provider read failed' })]
]) {
	test(`fix2169: ${label} refuses prekey-bundle-failed, nothing published`, async () => {
		const { events, encryptSets } = await runRotation(makeIdentity)
		assert.equal(events.at(-1)?.status, 'failed')
		assert.equal(events.at(-1)?.code, 'session/prekey-bundle-failed')
		assert.equal(encryptSets, 0)
	})
}
