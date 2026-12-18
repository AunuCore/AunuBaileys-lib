// fix329-fix1303 — batch 3.0.29 item 36 (HB-609 addendum 132):
// a fresh-chain message whose previousCounter runs ahead of
// the stored previous-chain counter inside the engine's 2000
// fill window (earlier messages still in transit) classified
// its MAC failure as signal/decrypt-failed — a strike against
// a session the genuine message then decrypted fine on. The
// fresh evidence now covers the fill-up window: the failure
// is the addendum-40 content verdict, signal/invalid-ciphertext.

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

// A sends x1..x4, B consumes only x1,x2 (stored previous
// counter 1); B replies, A steps the ratchet, y1 opens a
// fresh chain with previousCounter 3 — the fill-up window.
const setupMsgLegs = async () => {
	const { a, b } = await paired()
	const m1 = await a.encryptForPeer(B_ID, enc.encode('m1'))
	await b.decryptFromPeer(A_ID, m1.kind, m1.body)
	const r1 = await b.encryptForPeer(A_ID, enc.encode('r1'))
	await a.decryptFromPeer(B_ID, r1.kind, r1.body)
	const xs = []
	for (const text of ['x1', 'x2', 'x3', 'x4']) {
		xs.push(await a.encryptForPeer(B_ID, enc.encode(text)))
	}

	await b.decryptFromPeer(A_ID, xs[0].kind, xs[0].body)
	await b.decryptFromPeer(A_ID, xs[1].kind, xs[1].body)
	const r2 = await b.encryptForPeer(A_ID, enc.encode('r2'))
	await a.decryptFromPeer(B_ID, r2.kind, r2.body)
	const y1 = await a.encryptForPeer(B_ID, enc.encode('y1'))
	const y2 = await a.encryptForPeer(B_ID, enc.encode('y2'))
	return { a, b, xs, y1, y2 }
}

const corruptMacTail = (body) => {
	const copy = new Uint8Array(body)
	copy[copy.length - 1] ^= 1
	return copy
}

const isInvalidCiphertext = (err) => err?.code === 'signal/invalid-ciphertext'

test('fix1303: a fill-up fresh-chain MAC failure is the content verdict, not a strike', async () => {
	const { b, y1 } = await setupMsgLegs()
	await assert.rejects(() => b.decryptFromPeer(A_ID, y1.kind, corruptMacTail(y1.body)), isInvalidCiphertext)
	// The genuine message decrypts right after — the session
	// was never broken.
	assert.equal(dec.decode(await b.decryptFromPeer(A_ID, y1.kind, y1.body)), 'y1')
})

test('fix1303: repeated fill-up corruptions never escalate the verdict', async () => {
	const { b, xs, y1 } = await setupMsgLegs()
	for (let attempt = 0; attempt < 3; attempt += 1) {
		await assert.rejects(() => b.decryptFromPeer(A_ID, y1.kind, corruptMacTail(y1.body)), isInvalidCiphertext)
	}

	assert.equal(dec.decode(await b.decryptFromPeer(A_ID, y1.kind, y1.body)), 'y1')
	// The filled skipped slot still decrypts late.
	assert.equal(dec.decode(await b.decryptFromPeer(A_ID, xs[2].kind, xs[2].body)), 'x3')
})

test('fix1303: a counter-1-first fill-up opening classifies the same', async () => {
	const { b, y2 } = await setupMsgLegs()
	await assert.rejects(() => b.decryptFromPeer(A_ID, y2.kind, corruptMacTail(y2.body)), isInvalidCiphertext)
})

test('fix1303 control: the genuine fill-up opening and the exact-equality opening still decrypt', async () => {
	const first = await setupMsgLegs()
	assert.equal(dec.decode(await first.b.decryptFromPeer(A_ID, first.y1.kind, first.y1.body)), 'y1')

	const second = await setupMsgLegs()
	await second.b.decryptFromPeer(A_ID, second.xs[2].kind, second.xs[2].body)
	await second.b.decryptFromPeer(A_ID, second.xs[3].kind, second.xs[3].body)
	await assert.rejects(() => second.b.decryptFromPeer(A_ID, second.y1.kind, corruptMacTail(second.y1.body)), isInvalidCiphertext)
})
