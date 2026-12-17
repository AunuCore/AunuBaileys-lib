// fix327-c1-ratchet-slot-fill.test.mjs — batch
// 3.0.27 C1 item 70 (HB-982 add.157, fix1136): a
// ratchet step whose previousCounter fill lands a
// skipped slot exactly at the previous chain's
// counter (the honest residue of filling a chain
// the step then closes) made the session save guard
// refuse the record, surfacing a spurious
// store-failed on every such decrypt. The slot at
// the counter of a chain whose key material is gone
// is the buffered key for that counter, not a
// resurrected consumed key.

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

const signedIdByProvider = new WeakMap()
const bundleFor = async (provider, preKeyStart = 500) => {
	const identity = await provider.identityKeyPair()
	const registrationId = await provider.registrationId()
	const signedId = (signedIdByProvider.get(provider) ?? 0) + 1
	signedIdByProvider.set(provider, signedId)
	const signed = await provider.generateSignedPreKey(signedId)
	const preKeys = await provider.generatePreKeys(preKeyStart, 1)
	const first = preKeys[0]
	assert.ok(first)
	return {
		registrationId,
		identityKey: identity.publicKey,
		signedPreKey: { keyId: signed.keyId, publicKey: signed.keyPair.publicKey, signature: signed.signature },
		oneTimePreKey: { keyId: first.keyId, publicKey: first.keyPair.publicKey }
	}
}

const run = async (deliverLastBeforeStep) => {
	const failures = []
	const a = new EngineSignalProvider(new InMemorySignalStore())
	const b = new EngineSignalProvider(new InMemorySignalStore(), {
		onStoreFailure: (err) => failures.push(err.code)
	})
	await a.processPeerBundle(B_PEER, await bundleFor(b))
	await b.processPeerBundle(A_PEER, await bundleFor(a, 600))
	const m0 = await a.encryptForPeer(B_PEER, enc.encode('m0'))
	await b.decryptFromPeer(A_PEER, m0.kind, m0.body)
	const r0 = await b.encryptForPeer(A_PEER, enc.encode('r0'))
	await a.decryptFromPeer(B_PEER, r0.kind, r0.body)
	// A sends m1, m2 on the first chain; B decrypts m1
	// and (in the trial) leaves m2 delayed.
	const m1 = await a.encryptForPeer(B_PEER, enc.encode('m1'))
	const m2 = await a.encryptForPeer(B_PEER, enc.encode('m2'))
	await b.decryptFromPeer(A_PEER, 'msg', m1.body)
	if (deliverLastBeforeStep) {
		await b.decryptFromPeer(A_PEER, 'msg', m2.body)
	}
	// B replies; A ratchet-steps and sends m3 on the new
	// chain carrying previousCounter 2. B's step fills
	// the previous chain up to counter 2 — storing the
	// slot at the exact counter in the trial — and
	// closes it.
	const r1 = await b.encryptForPeer(A_PEER, enc.encode('r1'))
	await a.decryptFromPeer(B_PEER, r1.kind, r1.body)
	const m3 = await a.encryptForPeer(B_PEER, enc.encode('m3'))
	const before = failures.length
	assert.equal(dec.decode(await b.decryptFromPeer(A_PEER, 'msg', m3.body)), 'm3')
	return { a, b, m2, failuresDuringStep: failures.length - before }
}

test('item 70: a ratchet-step fill at the exact counter saves without a store failure', async () => {
	const { b, m2, failuresDuringStep } = await run(false)
	// Pre-fix: 1 (signal/store-failed from the save
	// guard refusing the slot at the closed chain's
	// counter).
	assert.equal(failuresDuringStep, 0)
	// The delayed m2 still decrypts through the buffered
	// slot, and its replay is still refused.
	assert.equal(dec.decode(await b.decryptFromPeer(A_PEER, 'msg', m2.body)), 'm2')
	assert.equal(await codeOf(() => b.decryptFromPeer(A_PEER, 'msg', m2.body)), 'signal/replayed-message')
})

test('item 70 control: delivering the last message before the step stays clean', async () => {
	const { failuresDuringStep } = await run(true)
	assert.equal(failuresDuringStep, 0)
})
