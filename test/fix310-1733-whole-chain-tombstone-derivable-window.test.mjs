// fix310-1733-whole-chain-tombstone-derivable-window.test.mjs —
// HB-1025 addendum 5 (batch 3.1.0 item 64): the whole-chain
// tombstone for an engine-evicted entry recorded only the
// one derivable counter C+1. A genuine delayed message at
// C+2..C+2000 — its key derivable from the same evicted
// material by the engine's fill — hit the addendum 24 veto
// (invalid-ciphertext, ack-drop) instead of the
// receipt-drawing corrupt-skipped-key C+1 receives. The
// tombstone now records the whole derivable window.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const enc = (s) => new TextEncoder().encode(s)
const dec = (b) => new TextDecoder().decode(b)
const A_ID = '628111'
const B_ID = '628222'

const settle = async (promise) => {
	try {
		return { ok: true, value: await promise }
	} catch (err) {
		return { ok: false, code: err && typeof err.code === 'string' ? err.code : 'NONE' }
	}
}

const bundleFor = async (provider) => {
	const own = await provider.ownPreKeyBundle({ oneTimeCount: 1 })
	return {
		registrationId: await provider.registrationId(),
		identityKey: (await provider.identityKeyPair()).publicKey,
		signedPreKey: { keyId: own.signedPreKey.keyId, publicKey: own.signedPreKey.keyPair.publicKey, signature: own.signedPreKey.signature },
		oneTimePreKey: { keyId: own.preKeys[0].keyId, publicKey: own.preKeys[0].keyPair.publicKey }
	}
}

// The E2 receiving chain is established at counter 0 with
// material held; m1/m2/m2000/m2001 are captured undelivered.
// Rekeys archive the entry; at 41 the engine evicts it.
const runCase = async (rekeys) => {
	const storeA = new InMemorySignalStore()
	const storeB = new InMemorySignalStore()
	const a = new EngineSignalProvider(storeA, { operationTimeoutMs: 120000 })
	const b = new EngineSignalProvider(storeB, { operationTimeoutMs: 120000 })
	await b.processPeerBundle(A_ID, await bundleFor(a))
	const m0 = await b.encryptForPeer(A_ID, enc('m0'))
	assert.equal(dec(await a.decryptFromPeer(B_ID, m0.kind, m0.body)), 'm0')
	const reply = await a.encryptForPeer(B_ID, enc('reply'))
	await b.decryptFromPeer(A_ID, reply.kind, reply.body)
	const x0 = await b.encryptForPeer(A_ID, enc('x0'))
	await a.decryptFromPeer(B_ID, x0.kind, x0.body)
	const captured = {}
	for (let counter = 1; counter <= 2001; counter += 1) {
		const message = await b.encryptForPeer(A_ID, enc(`m${counter}`))
		if (counter === 1 || counter === 2 || counter === 2000 || counter === 2001) {
			captured[counter] = message
		}
	}
	for (let i = 0; i < rekeys; i += 1) {
		await b.processPeerBundle(A_ID, await bundleFor(a))
		const rk = await b.encryptForPeer(A_ID, enc(`rekey-${i}`))
		await a.decryptFromPeer(B_ID, rk.kind, rk.body)
	}
	return { a, captured }
}

test('control: without eviction the delayed messages decrypt', async () => {
	const { a, captured } = await runCase(5)
	assert.equal(dec(await a.decryptFromPeer(B_ID, captured[1].kind, captured[1].body)), 'm1')
	assert.equal(dec(await a.decryptFromPeer(B_ID, captured[2].kind, captured[2].body)), 'm2')
})

test('after engine eviction C+1 and C+2 both classify corrupt-skipped-key', async () => {
	const { a, captured } = await runCase(41)
	const d1 = await settle(a.decryptFromPeer(B_ID, captured[1].kind, captured[1].body))
	assert.equal(d1.code, 'signal/corrupt-skipped-key')
	const d2 = await settle(a.decryptFromPeer(B_ID, captured[2].kind, captured[2].body))
	assert.equal(d2.code, 'signal/corrupt-skipped-key', 'C+2 was derivable from the evicted material')
})

test('the derivable window ends at C+2000; past it the veto stands', async () => {
	const { a, captured } = await runCase(41)
	const d2000 = await settle(a.decryptFromPeer(B_ID, captured[2000].kind, captured[2000].body))
	assert.equal(d2000.code, 'signal/corrupt-skipped-key')
	const d2001 = await settle(a.decryptFromPeer(B_ID, captured[2001].kind, captured[2001].body))
	assert.equal(d2001.code, 'signal/invalid-ciphertext', 'past the engine fill the chain could never have carried it')
})
