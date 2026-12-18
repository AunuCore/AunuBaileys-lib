// fix329-fix1305 — batch 3.0.29 item 38 (HB-609 addendum 134):
// the first reply to a session this side initiated has no
// stored receiving chain, so no previousCounter could ever
// prove freshness — its MAC failure fell through to
// signal/decrypt-failed, a strike against a healthy session.
// Counter 0 with previousCounter 0 against a session holding
// no receiving chain is the only shape the engine accepts
// there (a desynced peer re-initiates with a pre-key
// envelope), so the failure is the fresh-chain content
// verdict.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider } from '../dist/esm/signal/index.js'

const enc = new TextEncoder()
const dec = new TextDecoder()
const A_ID = '628111'
const B_ID = '628222'

const bundleFor = async (provider, preKeyStart = 1) => {
	const identity = await provider.identityKeyPair()
	const registrationId = await provider.registrationId()
	const signed = await provider.generateSignedPreKey(1)
	const preKeys = await provider.generatePreKeys(preKeyStart, 1)
	const first = preKeys[0]
	return {
		registrationId,
		identityKey: identity.publicKey,
		signedPreKey: { keyId: signed.keyId, publicKey: signed.keyPair.publicKey, signature: signed.signature },
		oneTimePreKey: { keyId: first.keyId, publicKey: first.keyPair.publicKey }
	}
}

const paired = async () => {
	const a = new EngineSignalProvider()
	const b = new EngineSignalProvider()
	await a.processPeerBundle(B_ID, await bundleFor(b))
	await b.processPeerBundle(A_ID, await bundleFor(a, 100))
	return { a, b }
}

// A initiates (pkmsg), B consumes it and replies with its
// first ratchet message — A holds no receiving chain yet.
const firstReply = async () => {
	const { a, b } = await paired()
	const p1 = await a.encryptForPeer(B_ID, enc.encode('p1'))
	await b.decryptFromPeer(A_ID, p1.kind, p1.body)
	const r1 = await b.encryptForPeer(A_ID, enc.encode('r1'))
	return { a, b, r1 }
}

const corruptMacTail = (body) => {
	const copy = new Uint8Array(body)
	copy[copy.length - 1] ^= 1
	return copy
}

test('fix1305: a first-reply MAC failure is the content verdict, not a strike', async () => {
	const { a, r1 } = await firstReply()
	await assert.rejects(
		() => a.decryptFromPeer(B_ID, r1.kind, corruptMacTail(r1.body)),
		(err) => err?.code === 'signal/invalid-ciphertext'
	)
	// The genuine reply decrypts right after.
	assert.equal(dec.decode(await a.decryptFromPeer(B_ID, r1.kind, r1.body)), 'r1')
})

test('fix1305 control: the genuine first reply decrypts', async () => {
	const { a, r1 } = await firstReply()
	assert.equal(dec.decode(await a.decryptFromPeer(B_ID, r1.kind, r1.body)), 'r1')
})
