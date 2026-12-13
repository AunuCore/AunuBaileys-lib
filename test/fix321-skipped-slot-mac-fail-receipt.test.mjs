// Fix 3.0.21 regression tests — HB-627 addendum 7: a MAC failure
// on a skipped-key slot that is still present was classified
// signal/replayed-message, the same verdict as a genuine replay.
// The message had never been committed, but the replay class is a
// validation drop (ack, no receipt), so no recovery signal ever
// reached the peer. A slot-present MAC failure is its own
// receipt-drawing class: signal/corrupt-skipped-key.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const enc = new TextEncoder()
const dec = new TextDecoder()

const bundleFor = async (provider) => {
	const bundle = await provider.ownPreKeyBundle({ oneTimeCount: 1 })
	return {
		registrationId: await provider.registrationId(),
		identityKey: (await provider.identityKeyPair()).publicKey,
		signedPreKey: { keyId: bundle.signedPreKey.keyId, publicKey: bundle.signedPreKey.keyPair.publicKey, signature: bundle.signedPreKey.signature },
		oneTimePreKey: { keyId: bundle.preKeys[0].keyId, publicKey: bundle.preKeys[0].keyPair.publicKey }
	}
}

/**
 * A and B with a live session. Both sides initiate, so B's first
 * messages travel as pre-key envelopes; A decrypts m2 first,
 * buffering slots 0 and 1. A reply then acknowledges B's session,
 * B sends m3 and m4 as ratchet messages, and A decrypts m4
 * first, buffering slot 3.
 */
const bufferedSlots = async () => {
	const storeA = new InMemorySignalStore()
	const a = new EngineSignalProvider(storeA)
	const b = new EngineSignalProvider(new InMemorySignalStore())
	await a.processPeerBundle('628222', await bundleFor(b))
	await b.processPeerBundle('628111', await bundleFor(a))
	const m0 = await b.encryptForPeer('628111', enc.encode('m0'))
	const m1 = await b.encryptForPeer('628111', enc.encode('m1'))
	const m2 = await b.encryptForPeer('628111', enc.encode('m2'))
	assert.equal(dec.decode(await a.decryptFromPeer('628222', m2.kind, m2.body)), 'm2')
	const reply = await a.encryptForPeer('628222', enc.encode('reply'))
	assert.equal(dec.decode(await b.decryptFromPeer('628111', reply.kind, reply.body)), 'reply')
	const m3 = await b.encryptForPeer('628111', enc.encode('m3'))
	const m4 = await b.encryptForPeer('628111', enc.encode('m4'))
	assert.equal(m3.kind, 'msg')
	assert.equal(dec.decode(await a.decryptFromPeer('628222', m4.kind, m4.body)), 'm4')
	return { a, storeA, m0, m1, m3 }
}

const corruptSlot = async (store, address, counter) => {
	const parsed = JSON.parse(await store.loadSession(address))
	let flipped = false
	for (const session of Object.values(parsed._sessions)) {
		for (const chain of Object.values(session._chains)) {
			if (chain.chainType === 2 && chain.messageKeys && chain.messageKeys[String(counter)] !== undefined) {
				const bytes = Buffer.from(chain.messageKeys[String(counter)], 'base64')
				bytes[0] ^= 0xff
				chain.messageKeys[String(counter)] = bytes.toString('base64')
				flipped = true
			}
		}
	}

	assert.ok(flipped, `slot ${counter} exists to corrupt`)
	await store.saveSession(address, JSON.stringify(parsed))
}

test('HB-627 add. 7: a MAC failure on a present skipped slot is corrupt-skipped-key, not a replay', async () => {
	const { a, storeA, m0, m1 } = await bufferedSlots()
	// Control: the untouched slot decrypts.
	assert.equal(dec.decode(await a.decryptFromPeer('628222', m1.kind, m1.body)), 'm1')
	// Corrupt the remaining slot's stored key: the message was
	// never committed, its slot is present, and its MAC now fails.
	await corruptSlot(storeA, '628222.1', 0)
	await assert.rejects(a.decryptFromPeer('628222', m0.kind, m0.body), (err) => {
		assert.equal(err.code, 'signal/corrupt-skipped-key')
		return true
	})
})

test('HB-627 add. 7: a transit-corrupted ciphertext for a present slot draws the same class', async () => {
	const { a, m3 } = await bufferedSlots()
	// Flip a trailing MAC byte of the ratchet message: the slot
	// is present and intact, the ciphertext is what is corrupt.
	const damaged = new Uint8Array(m3.body)
	damaged[damaged.length - 1] ^= 0xff
	await assert.rejects(a.decryptFromPeer('628222', m3.kind, damaged), (err) => err.code === 'signal/corrupt-skipped-key')
})

test('HB-627 add. 7 control: a genuine replay still answers replayed-message', async () => {
	const { a, m3 } = await bufferedSlots()
	assert.equal(dec.decode(await a.decryptFromPeer('628222', m3.kind, m3.body)), 'm3')
	await assert.rejects(a.decryptFromPeer('628222', m3.kind, m3.body), (err) => err.code === 'signal/replayed-message')
})
