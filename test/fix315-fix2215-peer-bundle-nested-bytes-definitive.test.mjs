// fix2215 (HB-729 addendum 62): a lawful peer bundle whose
// nested bytes (identityKey, signedPreKey publicKey/signature,
// oneTimePreKey publicKey) carried a definitive field built a
// session and pinned TOFU from material declared failed.
// validateBundle now judges those bytes. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider } from '../dist/esm/signal/index.js'

const B_ID = '628222'

const withDefinitive = (bytes, field) => {
	const answer = new Uint8Array(bytes)
	if (field === 'error') answer.error = 'store unavailable'
	else answer.acknowledged = false
	return answer
}

const bundleFor = async (provider) => {
	const identity = await provider.identityKeyPair()
	const registrationId = await provider.registrationId()
	const signed = await provider.generateSignedPreKey(1)
	const preKeys = await provider.generatePreKeys(500, 1)
	return {
		registrationId,
		identityKey: identity.publicKey,
		signedPreKey: { keyId: signed.keyId, publicKey: signed.keyPair.publicKey, signature: signed.signature },
		oneTimePreKey: { keyId: preKeys[0].keyId, publicKey: preKeys[0].keyPair.publicKey }
	}
}

const treatments = [
	['identityKey bytes with error', (bundle) => ({ ...bundle, identityKey: withDefinitive(bundle.identityKey, 'error') })],
	[
		'signedPreKey.publicKey bytes with acknowledged false',
		(bundle) => ({ ...bundle, signedPreKey: { ...bundle.signedPreKey, publicKey: withDefinitive(bundle.signedPreKey.publicKey, 'acknowledged') } })
	],
	[
		'signedPreKey.signature bytes with error',
		(bundle) => ({ ...bundle, signedPreKey: { ...bundle.signedPreKey, signature: withDefinitive(bundle.signedPreKey.signature, 'error') } })
	],
	[
		'oneTimePreKey.publicKey bytes with acknowledged false',
		(bundle) => ({ ...bundle, oneTimePreKey: { ...bundle.oneTimePreKey, publicKey: withDefinitive(bundle.oneTimePreKey.publicKey, 'acknowledged') } })
	]
]

for (const [label, mutate] of treatments) {
	test(`fix2215: a bundle with ${label} refuses invalid-bundle`, async () => {
		const peer = new EngineSignalProvider()
		const bundle = mutate(await bundleFor(peer))
		const provider = new EngineSignalProvider()
		await assert.rejects(provider.processPeerBundle(B_ID, bundle), (err) => err.code === 'signal/invalid-bundle')
	})
}

test('fix2215 control: a plain lawful bundle still processes', async () => {
	const peer = new EngineSignalProvider()
	const provider = new EngineSignalProvider()
	await provider.processPeerBundle(B_ID, await bundleFor(peer))
	assert.ok(await provider.peerSessionInfo(B_ID))
})

test('fix2215 contrast: an error-only identityKey still refuses invalid-bundle', async () => {
	const peer = new EngineSignalProvider()
	const bundle = { ...(await bundleFor(peer)), identityKey: { error: 'store unavailable' } }
	const provider = new EngineSignalProvider()
	await assert.rejects(provider.processPeerBundle(B_ID, bundle), (err) => err.code === 'signal/invalid-bundle')
})
