// fix1478-fresh-chain-trial-cross-session-budget.test.mjs —
// HB-1090 addendum 4 (batch 3.0.31 item 10): the pre-check's
// fresh-chain trial decryption paid ~2000 MAC + 1 DH per
// stored session with no cross-session budget and no memo on
// the strike arm — a forged counter-1999 stanza re-paid the
// full fill per archived session on every repeat. Trials now
// share one step budget, memoise per session, and the strike
// verdict memoises like the content verdict. Costs are
// counted at the engine crypto seam, not by wall clock.

import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import test from 'node:test'

const require = createRequire(import.meta.url)
const libsignal = require('libsignal')

let mac1 = 0
let agreements = 0
const origMac = libsignal.crypto.calculateMAC
libsignal.crypto.calculateMAC = (key, data) => {
	if (data.length === 1) mac1 += 1
	return origMac(key, data)
}
const origAgreement = libsignal.curve.calculateAgreement
libsignal.curve.calculateAgreement = (pub, priv) => {
	agreements += 1
	return origAgreement(pub, priv)
}

const { EngineSignalProvider, InMemorySignalStore } = await import('../dist/esm/signal/index.js')

const A_ID = '628111'
const B_ID = '628222'
const enc = new TextEncoder()
const dec = new TextDecoder()

const bundleFor = async (provider, preKeyStart) => {
	const identity = await provider.identityKeyPair()
	const registrationId = await provider.registrationId()
	const signed = await provider.generateSignedPreKey(1)
	const preKeys = await provider.generatePreKeys(preKeyStart, 1)
	return {
		registrationId,
		identityKey: identity.publicKey,
		signedPreKey: { keyId: signed.keyId, publicKey: signed.keyPair.publicKey, signature: signed.signature },
		oneTimePreKey: { keyId: preKeys[0].keyId, publicKey: preKeys[0].keyPair.publicKey }
	}
}

const buildVictim = async (rounds) => {
	const storeA = new InMemorySignalStore()
	const a = new EngineSignalProvider(storeA)
	const b = new EngineSignalProvider()
	for (let round = 0; round < rounds; round += 1) {
		await a.processPeerBundle(B_ID, await bundleFor(b, 100 + round * 10))
		const hello = await a.encryptForPeer(B_ID, enc.encode(`hello-${round}`))
		await b.decryptFromPeer(A_ID, hello.kind, hello.body)
		const reply = await b.encryptForPeer(A_ID, enc.encode(`reply-${round}`))
		await a.decryptFromPeer(B_ID, reply.kind, reply.body)
		const follow = await a.encryptForPeer(B_ID, enc.encode(`follow-${round}`))
		await b.decryptFromPeer(A_ID, follow.kind, follow.body)
	}
	return { a, b }
}

const varint = (value) => {
	const bytes = []
	let v = value
	do {
		let byte = v % 128
		v = Math.floor(v / 128)
		if (v > 0) byte += 128
		bytes.push(byte)
	} while (v > 0)
	return bytes
}
const forgedMsg = (counter, previousCounter, fillByte) => {
	const ephemeral = libsignal.curve.generateKeyPair().pubKey
	const ciphertext = Buffer.alloc(16, fillByte)
	const mac = Buffer.alloc(8, 0xa5)
	const fields = [
		...varint((1 << 3) | 2),
		...varint(ephemeral.length),
		...ephemeral,
		...varint((2 << 3) | 0),
		...varint(counter),
		...varint((3 << 3) | 0),
		...varint(previousCounter),
		...varint((4 << 3) | 2),
		...varint(ciphertext.length),
		...ciphertext
	]
	return new Uint8Array([0x33, ...fields, ...mac])
}

const attempt = async (a, body) => {
	mac1 = 0
	agreements = 0
	let verdict
	try {
		await a.decryptFromPeer(B_ID, 'msg', body)
		verdict = 'DECRYPTED'
	} catch (err) {
		verdict = err.code ?? err.name
	}
	return { verdict, mac1, agreements }
}

test('forged counter-1999 stanza: budgeted first spend, memoised repeat, genuine traffic unaffected', async () => {
	const { a, b } = await buildVictim(12)
	const forged = forgedMsg(1999, 1, 0x41)

	const p1 = await attempt(a, forged)
	assert.equal(p1.verdict, 'signal/decrypt-failed')
	assert.ok(p1.mac1 < 16_000, `first spend must be budgeted (mac1=${p1.mac1}, pre-fix 28002)`)
	assert.ok(p1.agreements <= 6, `DH count must be budgeted (agreements=${p1.agreements}, pre-fix 14)`)

	const p2 = await attempt(a, forged)
	assert.equal(p2.verdict, 'signal/decrypt-failed')
	assert.ok(p2.mac1 < 100, `identical repeat answers from the strike memo (mac1=${p2.mac1})`)

	const p6 = await attempt(a, forgedMsg(1999, 1, 0x43))
	assert.equal(p6.verdict, 'signal/decrypt-failed')
	assert.ok(p6.mac1 < 16_000, `variant stanza stays budgeted (mac1=${p6.mac1})`)

	const genuine = await b.encryptForPeer(A_ID, enc.encode('genuine-after-attack'))
	const opened = await a.decryptFromPeer(B_ID, genuine.kind, genuine.body)
	assert.equal(dec.decode(opened.plaintext ?? opened), 'genuine-after-attack')
})
