// fix329-fix1304 — batch 3.0.29 item 37 (HB-609 addendum 133):
// the archived mirror of fix1303 — a pre-rekey message
// opening a fresh chain against the archived entry with a
// fill-up previousCounter classified its MAC failure as a
// strike against the healthy open session. The archived
// fresh evidence now covers the fill-up window too.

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
	return { a, b, xs, y1 }
}

// A re-bundles under a new base key: B archives the old
// A session, and y1 becomes a pre-rekey message against it.
const rebundle = async (a, b) => {
	await a.processPeerBundle(B_ID, await bundleFor(b, 500))
	const p = await a.encryptForPeer(B_ID, enc.encode('rebundled'))
	await b.decryptFromPeer(A_ID, p.kind, p.body)
}

const corruptMacTail = (body) => {
	const copy = new Uint8Array(body)
	copy[copy.length - 1] ^= 1
	return copy
}

const isInvalidCiphertext = (err) => err?.code === 'signal/invalid-ciphertext'

test('fix1304: an archived fill-up fresh-chain MAC failure is the content verdict', async () => {
	const { a, b, y1 } = await setupMsgLegs()
	await rebundle(a, b)
	await assert.rejects(() => b.decryptFromPeer(A_ID, y1.kind, corruptMacTail(y1.body)), isInvalidCiphertext)
})

test('fix1304 control: the genuine archived fill-up message still decrypts', async () => {
	const { a, b, y1 } = await setupMsgLegs()
	await rebundle(a, b)
	assert.equal(dec.decode(await b.decryptFromPeer(A_ID, y1.kind, y1.body)), 'y1')
})

test('fix1304 control: the archived exact-equality opening keeps its verdict', async () => {
	const { a, b, xs, y1 } = await setupMsgLegs()
	await b.decryptFromPeer(A_ID, xs[2].kind, xs[2].body)
	await b.decryptFromPeer(A_ID, xs[3].kind, xs[3].body)
	await rebundle(a, b)
	await assert.rejects(() => b.decryptFromPeer(A_ID, y1.kind, corruptMacTail(y1.body)), isInvalidCiphertext)
})
