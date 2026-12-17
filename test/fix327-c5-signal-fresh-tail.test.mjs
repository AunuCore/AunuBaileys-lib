// fix327-c5-signal-fresh-tail.test.mjs — batch 3.0.27
// cluster C5-recv: HB-609 add.111 (a fresh chain at
// counter 1..1999 with an exactly-matching
// previousCounter took a decrypt-failed strike instead
// of the fresh-chain content verdict) and HB-609
// add.112 (a dangling scalar-varint pkmsg tail passed
// the trim into an engine decode strike).

import assert from 'node:assert/strict'
import test from 'node:test'

import { SignalError } from '../dist/esm/kernel/errors.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const A_PEER = '628111'
const B_PEER = '628222'
const enc = new TextEncoder()
const dec = new TextDecoder()

const codeOf = async (fn) => {
	try {
		await fn()
		return 'NO-THROW'
	} catch (err) {
		return err instanceof SignalError ? err.code : `RAW:${String(err)}`
	}
}

const bundleOf = async (provider) => {
	const bundle = await provider.ownPreKeyBundle({ oneTimeCount: 1 })
	return {
		registrationId: await provider.registrationId(),
		identityKey: (await provider.identityKeyPair()).publicKey,
		signedPreKey: {
			keyId: bundle.signedPreKey.keyId,
			publicKey: bundle.signedPreKey.keyPair.publicKey,
			signature: bundle.signedPreKey.signature
		},
		oneTimePreKey: { keyId: bundle.preKeys[0].keyId, publicKey: bundle.preKeys[0].keyPair.publicKey }
	}
}

const firstContact = async () => {
	const a = new EngineSignalProvider(new InMemorySignalStore())
	const b = new EngineSignalProvider(new InMemorySignalStore())
	await a.processPeerBundle(B_PEER, await bundleOf(b))
	const first = await a.encryptForPeer(B_PEER, enc.encode('first'))
	assert.equal(first.kind, 'pkmsg')
	return { a, b, first }
}

/** A and B with A stepped onto a fresh sending chain: n0..n2 ride it. */
const freshChain = async () => {
	const { a, b, first } = await firstContact()
	assert.equal(dec.decode(await b.decryptFromPeer(A_PEER, 'pkmsg', first.body)), 'first')
	const reply = await b.encryptForPeer(A_PEER, enc.encode('reply'))
	assert.equal(dec.decode(await a.decryptFromPeer(B_PEER, reply.kind, reply.body)), 'reply')
	const chain = []
	for (const text of ['n0', 'n1', 'n2']) {
		chain.push(await a.encryptForPeer(B_PEER, enc.encode(text)))
	}
	return { a, b, chain }
}

const corruptMac = (body) => {
	const out = Uint8Array.from(body)
	out[out.length - 1] ^= 0xff
	return out
}

test('HB-609 add.111: a MAC failure on a fresh chain at counter 2 is a content verdict, not a strike', async () => {
	const { b, chain } = await freshChain()
	// Deliver counter 2 first (counters 0-1 reordered
	// away), with transit-corrupted MAC bytes.
	assert.equal(await codeOf(() => b.decryptFromPeer(A_PEER, 'msg', corruptMac(chain[2].body))), 'signal/invalid-ciphertext')
	// The session was never harmed: the genuine counter 2
	// still decrypts, filling the skipped slots.
	assert.equal(dec.decode(await b.decryptFromPeer(A_PEER, 'msg', chain[2].body)), 'n2')
	assert.equal(dec.decode(await b.decryptFromPeer(A_PEER, 'msg', chain[0].body)), 'n0')
})

test('HB-609 add.111 controls: counter 0 keeps its verdict and genuine reorder decrypts', async () => {
	const { b, chain } = await freshChain()
	assert.equal(await codeOf(() => b.decryptFromPeer(A_PEER, 'msg', corruptMac(chain[0].body))), 'signal/invalid-ciphertext')
	assert.equal(dec.decode(await b.decryptFromPeer(A_PEER, 'msg', chain[2].body)), 'n2')
})

test('HB-609 add.112: a dangling scalar-varint pkmsg tail is invalid-ciphertext, never a strike', async () => {
	const { b, first } = await firstContact()
	// Duplicate field 6 with a varint dangling on its
	// continuation bit, appended to a genuine envelope.
	const body = Uint8Array.from([...first.body, 0x30, 0x80])
	assert.equal(await codeOf(() => b.decryptFromPeer(A_PEER, 'pkmsg', body)), 'signal/invalid-ciphertext')
	// The session was never touched: the genuine envelope
	// still decrypts.
	assert.equal(dec.decode(await b.decryptFromPeer(A_PEER, 'pkmsg', first.body)), 'first')
})

test('HB-609 add.112 controls: complete tails still decrypt and bare tags still refuse', async () => {
	{
		const { b, first } = await firstContact()
		const body = Uint8Array.from([...first.body, 0x38, 0x01])
		assert.equal(dec.decode(await b.decryptFromPeer(A_PEER, 'pkmsg', body)), 'first')
	}
	{
		const { b, first } = await firstContact()
		const body = Uint8Array.from([...first.body, 0x30])
		assert.equal(await codeOf(() => b.decryptFromPeer(A_PEER, 'pkmsg', body)), 'signal/invalid-ciphertext')
	}
})
