// fix2175 (HB-1015 addendum 118): a stored signed pre-key
// whose nested keyPair record carried a definitive field
// (a non-empty error, or acknowledged:false) beside lawful
// key material passed the snapshot and the shape guard and
// was published in the bundle — material from a read the
// store declared failed became the public pin. The nested
// keyPair is now judged like the top-level record, on the
// signed pre-key and the one-time pre-key guards alike.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const withDefinitive = (keyPair, field) => {
	const answer = { ...keyPair }
	if (field === 'error') answer.error = 'store unavailable'
	else answer.acknowledged = false
	return answer
}

const bootstrapped = async () => {
	const store = new InMemorySignalStore()
	const provider = new EngineSignalProvider(store)
	await provider.identityKeyPair()
	const signed = await provider.generateSignedPreKey(1)
	return { store, provider, signed }
}

for (const field of ['error', 'acknowledged']) {
	test(`fix2175: a signed pre-key keyPair with a definitive ${field} field refuses corrupt-signed-pre-key`, async () => {
		const { store, provider, signed } = await bootstrapped()
		store.loadSignedPreKey = async () => ({ ...signed, keyPair: withDefinitive(signed.keyPair, field) })
		await assert.rejects(provider.ownPreKeyBundle({ oneTimeCount: 1 }), (err) => err.code === 'signal/corrupt-signed-pre-key')
	})

	test(`fix2175: a one-time pre-key keyPair with a definitive ${field} field is not re-offered`, async () => {
		const { store, provider } = await bootstrapped()
		const first = await provider.ownPreKeyBundle({ oneTimeCount: 1, reuseUnconsumedOneTimeKey: true, reusePeerId: '628222' })
		const offered = first.preKeys[0]
		store.loadPreKey = async () => ({ keyId: offered.keyId, keyPair: withDefinitive(offered.keyPair, field) })
		const second = await provider.ownPreKeyBundle({ oneTimeCount: 1, reuseUnconsumedOneTimeKey: true, reusePeerId: '628222' })
		assert.notEqual(second.preKeys[0].keyId, offered.keyId)
	})
}

test('fix2175 control: a plain stored signed pre-key still publishes as itself', async () => {
	const { provider, signed } = await bootstrapped()
	const bundle = await provider.ownPreKeyBundle({ oneTimeCount: 1 })
	assert.equal(bundle.signedPreKey.keyId, signed.keyId)
})

test('fix2175 control: a plain stored one-time pre-key is still re-offered', async () => {
	const { provider } = await bootstrapped()
	const first = await provider.ownPreKeyBundle({ oneTimeCount: 1, reuseUnconsumedOneTimeKey: true, reusePeerId: '628222' })
	const second = await provider.ownPreKeyBundle({ oneTimeCount: 1, reuseUnconsumedOneTimeKey: true, reusePeerId: '628222' })
	assert.equal(second.preKeys[0].keyId, first.preKeys[0].keyId)
})

test('fix2175 contrast: an error-only keyPair still refuses corrupt-signed-pre-key', async () => {
	const { store, provider, signed } = await bootstrapped()
	store.loadSignedPreKey = async () => ({ ...signed, keyPair: { error: 'store unavailable' } })
	await assert.rejects(provider.ownPreKeyBundle({ oneTimeCount: 1 }), (err) => err.code === 'signal/corrupt-signed-pre-key')
})
