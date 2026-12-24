// fix2216 (HB-1004 addendum 396): lawful 1:1 plaintext and
// ciphertext bodies carrying a definitive field were still
// encrypted/decrypted — the definitive judgement was missing
// at the provider boundary validators. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider } from '../dist/esm/signal/index.js'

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

let signedSeq = 0
const bundleFor = async (provider, preKeyStart) => {
	const identity = await provider.identityKeyPair()
	const registrationId = await provider.registrationId()
	signedSeq += 1
	const signed = await provider.generateSignedPreKey(signedSeq)
	const preKeys = await provider.generatePreKeys(preKeyStart, 1)
	return {
		registrationId,
		identityKey: identity.publicKey,
		signedPreKey: { keyId: signed.keyId, publicKey: signed.keyPair.publicKey, signature: signed.signature },
		oneTimePreKey: { keyId: preKeys[0].keyId, publicKey: preKeys[0].keyPair.publicKey }
	}
}

const pairedPeers = async () => {
	const a = new EngineSignalProvider()
	const b = new EngineSignalProvider()
	await a.processPeerBundle(B_ID, await bundleFor(b, 500))
	await b.processPeerBundle(A_ID, await bundleFor(a, 600))
	return { a, b }
}

for (const field of ['error', 'acknowledged']) {
	test(`fix2216: plaintext bytes with a definitive ${field} field refuse invalid-argument`, async () => {
		const { a } = await pairedPeers()
		await assert.rejects(a.encryptForPeer(B_ID, withDefinitive(enc.encode('hello-signal'), field)), (err) => err.code === 'signal/invalid-argument')
	})

	test(`fix2216: ciphertext body bytes with a definitive ${field} field refuse invalid-ciphertext`, async () => {
		const { a, b } = await pairedPeers()
		const message = await a.encryptForPeer(B_ID, enc.encode('hello-signal'))
		await assert.rejects(b.decryptFromPeer(A_ID, message.kind, withDefinitive(message.body, field)), (err) => err.code === 'signal/invalid-ciphertext')
	})
}

test('fix2216 control: plain plaintext still encrypts and decrypts', async () => {
	const { a, b } = await pairedPeers()
	const message = await a.encryptForPeer(B_ID, enc.encode('hello-signal'))
	assert.equal(message.kind, 'pkmsg')
	assert.ok(message.body.length > 0)
	assert.equal(dec.decode(await b.decryptFromPeer(A_ID, message.kind, message.body)), 'hello-signal')
})

test('fix2216 contrast: error-only plaintext and body keep their verdicts', async () => {
	const { a, b } = await pairedPeers()
	await assert.rejects(a.encryptForPeer(B_ID, { error: 'store unavailable' }), (err) => err.code === 'signal/invalid-argument')
	const message = await a.encryptForPeer(B_ID, enc.encode('hello-signal'))
	await assert.rejects(b.decryptFromPeer(A_ID, message.kind, { error: 'store unavailable' }), (err) => err.code === 'signal/invalid-ciphertext')
})
