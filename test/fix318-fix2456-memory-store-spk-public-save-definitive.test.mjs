// fix2456 (HB-625 addendum 46): proof the tree already
// refuses a lawful signed-pre-key publicKey carrying a
// definitive field at the memory store's save boundary —
// copyPreKey routes the public key through reqPublicKey,
// whose reqBytes judgement (fix2271-fix2273) names the
// definitive refusal signal/invalid-record, exactly like
// the signature/private arms fix2272 closed. Nothing is
// stored. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const withDefinitive = (bytes, field, value, asBuffer = false) => {
	const answer = asBuffer ? Buffer.from(bytes) : new Uint8Array(bytes)
	answer[field] = value
	return answer
}

const lawfulSignature = () => new Uint8Array(64).fill(9)

const definitiveFields = [
	['error', 'store unavailable'],
	['errors', [{ message: 'store unavailable' }]],
	['acknowledged', false]
]

for (const [field, value] of definitiveFields) {
	test(`fix2456: saveSignedPreKey public bytes with a definitive ${field} field refuse invalid-record`, async () => {
		const store = new InMemorySignalStore()
		const pair = await new EngineSignalProvider().identityKeyPair()
		await assert.rejects(
			store.saveSignedPreKey({
				keyId: 3,
				keyPair: { publicKey: withDefinitive(pair.publicKey, field, value), privateKey: pair.privateKey },
				signature: lawfulSignature()
			}),
			(err) => err.code === 'signal/invalid-record'
		)
		assert.equal(await store.loadSignedPreKey(3), undefined)
	})

	test(`fix2456: saveSignedPreKey Buffer-form public bytes with a definitive ${field} field refuse invalid-record`, async () => {
		const store = new InMemorySignalStore()
		const pair = await new EngineSignalProvider().identityKeyPair()
		await assert.rejects(
			store.saveSignedPreKey({
				keyId: 3,
				keyPair: { publicKey: withDefinitive(pair.publicKey, field, value, true), privateKey: pair.privateKey },
				signature: lawfulSignature()
			}),
			(err) => err.code === 'signal/invalid-record'
		)
		assert.equal(await store.loadSignedPreKey(3), undefined)
	})
}

test('fix2456 control: a plain signed pre-key save still lands and reads back', async () => {
	const store = new InMemorySignalStore()
	const pair = await new EngineSignalProvider().identityKeyPair()
	await store.saveSignedPreKey({ keyId: 3, keyPair: pair, signature: lawfulSignature() })
	assert.deepEqual((await store.loadSignedPreKey(3)).keyPair.publicKey, pair.publicKey)
})

test('fix2456 control: empty definitive fields on public bytes stay lawful', async () => {
	const store = new InMemorySignalStore()
	const pair = await new EngineSignalProvider().identityKeyPair()
	const publicKey = withDefinitive(pair.publicKey, 'error', '')
	publicKey.errors = []
	publicKey.acknowledged = true
	await store.saveSignedPreKey({ keyId: 3, keyPair: { publicKey, privateKey: pair.privateKey }, signature: lawfulSignature() })
	assert.deepEqual((await store.loadSignedPreKey(3)).keyPair.publicKey, pair.publicKey)
})

test('fix2456 contrast: an error-only public key keeps invalid-record', async () => {
	const store = new InMemorySignalStore()
	const pair = await new EngineSignalProvider().identityKeyPair()
	await assert.rejects(
		store.saveSignedPreKey({
			keyId: 3,
			keyPair: { publicKey: { error: 'store unavailable' }, privateKey: pair.privateKey },
			signature: lawfulSignature()
		}),
		(err) => err.code === 'signal/invalid-record'
	)
	assert.equal(await store.loadSignedPreKey(3), undefined)
})
