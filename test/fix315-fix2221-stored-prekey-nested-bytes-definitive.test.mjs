// fix2221 (HB-1015 addendum 123): continuation of fix2175
// from the nested keyPair record to the bytes inside it — a
// stored pre-key / signed pre-key whose keyPair bytes or
// signature carried a definitive field still decrypted pkmsg
// traffic / was re-published as the same signed pre-key.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const enc = new TextEncoder()
const dec = new TextDecoder()
const A_ID = '628111'
const B_ID = '628222'

const withDefinitive = (bytes, field) => {
	const answer = new Uint8Array(bytes)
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

const signedTreatments = [
	['keyPair.publicKey bytes with acknowledged false', (signed) => ({ ...signed, keyPair: { ...signed.keyPair, publicKey: withDefinitive(signed.keyPair.publicKey, 'acknowledged') } })],
	['keyPair.privateKey bytes with error', (signed) => ({ ...signed, keyPair: { ...signed.keyPair, privateKey: withDefinitive(signed.keyPair.privateKey, 'error') } })],
	['signature bytes with error', (signed) => ({ ...signed, signature: withDefinitive(signed.signature, 'error') })]
]

for (const [label, mutate] of signedTreatments) {
	test(`fix2221: a signed pre-key with ${label} refuses corrupt-signed-pre-key`, async () => {
		const { store, provider, signed } = await bootstrapped()
		const treatment = mutate(signed)
		store.loadSignedPreKey = async () => treatment
		await assert.rejects(provider.ownPreKeyBundle({ oneTimeCount: 1 }), (err) => err.code === 'signal/corrupt-signed-pre-key')
	})
}

// A pkmsg from A to B, with B's stored one-time pre-key record
// swapped for the treatment before B decrypts.
const pkmsgToB = async (mutatePreKey) => {
	const storeB = new InMemorySignalStore()
	const a = new EngineSignalProvider()
	const b = new EngineSignalProvider(storeB)
	const identityB = await b.identityKeyPair()
	const registrationIdB = await b.registrationId()
	const signedB = await b.generateSignedPreKey(1)
	const preKeysB = await b.generatePreKeys(500, 1)
	await a.processPeerBundle(B_ID, {
		registrationId: registrationIdB,
		identityKey: identityB.publicKey,
		signedPreKey: { keyId: signedB.keyId, publicKey: signedB.keyPair.publicKey, signature: signedB.signature },
		oneTimePreKey: { keyId: preKeysB[0].keyId, publicKey: preKeysB[0].keyPair.publicKey }
	})
	const message = await a.encryptForPeer(B_ID, enc.encode('hello-signal'))
	if (mutatePreKey) {
		const treatment = mutatePreKey(preKeysB[0])
		storeB.loadPreKey = async () => treatment
	}
	return { b, message }
}

const preKeyTreatments = [
	['keyPair.publicKey bytes with error', (record) => ({ ...record, keyPair: { ...record.keyPair, publicKey: withDefinitive(record.keyPair.publicKey, 'error') } })],
	['keyPair.privateKey bytes with acknowledged false', (record) => ({ ...record, keyPair: { ...record.keyPair, privateKey: withDefinitive(record.keyPair.privateKey, 'acknowledged') } })]
]

for (const [label, mutate] of preKeyTreatments) {
	test(`fix2221: a one-time pre-key with ${label} refuses corrupt-pre-key on decrypt`, async () => {
		const { b, message } = await pkmsgToB(mutate)
		await assert.rejects(b.decryptFromPeer(A_ID, message.kind, message.body), (err) => err.code === 'signal/corrupt-pre-key')
	})
}

test('fix2221 control: plain stored records still publish and decrypt', async () => {
	const { provider, signed } = await bootstrapped()
	const bundle = await provider.ownPreKeyBundle({ oneTimeCount: 1 })
	assert.equal(bundle.signedPreKey.keyId, signed.keyId)
	const { b, message } = await pkmsgToB(undefined)
	assert.equal(dec.decode(await b.decryptFromPeer(A_ID, message.kind, message.body)), 'hello-signal')
})

test('fix2221 contrast: error-only nested material keeps its verdicts', async () => {
	const { store, provider, signed } = await bootstrapped()
	store.loadSignedPreKey = async () => ({ ...signed, signature: { error: 'store unavailable' } })
	await assert.rejects(provider.ownPreKeyBundle({ oneTimeCount: 1 }), (err) => err.code === 'signal/corrupt-signed-pre-key')
	const { b, message } = await pkmsgToB(() => ({ error: 'store unavailable' }))
	await assert.rejects(b.decryptFromPeer(A_ID, message.kind, message.body), (err) => err.code === 'signal/store-failed')
})
