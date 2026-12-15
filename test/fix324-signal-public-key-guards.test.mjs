// fix324-signal-public-key-guards.test.mjs — Batch 3.0.24
// regression tests (group E, signal):
// - HB-1004 add. 263: the public-key predicate called
//   subarray() on the caller's view; a species-throwing
//   subclass escaped as a raw Error and the prekey store
//   took a strike for malformed host material.
// - HB-1004 add. 271: a lying subarray() returned a genuine
//   u-coordinate for a small-order intrinsic key, passing
//   the low-order check at both signal stores and poisoning
//   the slot with a pin the load guard refuses.
// - HB-636 add. 35: the session save guard's local
//   public-key predicate skipped the low-order check the
//   load guard applies, so a small-order record saved
//   cleanly and every load refused it as corrupt-session.
// All three predicates now measure an intrinsic copy.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { SignalError } from '../dist/esm/kernel/errors.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const enc = new TextEncoder()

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

const genuineSessionText = async () => {
	const sa = new InMemorySignalStore()
	const a = new EngineSignalProvider(sa)
	const b = new EngineSignalProvider(new InMemorySignalStore())
	await a.processPeerBundle('628222', await bundleOf(b))
	await a.encryptForPeer('628222', enc.encode('seed'))
	return sa.loadSession('628222.1')
}

class SpeciesBoom extends Uint8Array {
	static get [Symbol.species]() {
		throw new Error('species boom')
	}
}

class LyingSubarray extends Uint8Array {
	constructor(bytes, fabricated) {
		super(bytes)
		this.fabricated = fabricated
	}

	subarray() {
		return new Uint8Array(this.fabricated)
	}
}

test('HB-1004 add. 263: a species-throwing public key is judged by its bytes, not a raw throw', async () => {
	const a = new EngineSignalProvider(new InMemorySignalStore())
	const b = new EngineSignalProvider(new InMemorySignalStore())
	const bundle = await bundleOf(b)
	// The genuine identity key in a species-throwing wrapper:
	// subarray() on it throws, but the bytes are a real key.
	bundle.identityKey = new SpeciesBoom(bundle.identityKey)
	await a.processPeerBundle('628222', bundle)
	const message = await a.encryptForPeer('628222', enc.encode('species'))
	assert.equal(new TextDecoder().decode(await b.decryptFromPeer('628111', message.kind, message.body)), 'species')

	// The store save boundary judges the same wrapper by its
	// intrinsic bytes instead of escaping raw.
	const store = new InMemorySignalStore()
	const pin = new SpeciesBoom((await b.identityKeyPair()).publicKey)
	await store.savePeerIdentity('628222.1', pin)
	assert.deepEqual([...(await store.loadPeerIdentity('628222.1'))], [...(await b.identityKeyPair()).publicKey])
})

test('HB-1004 add. 271: a lying subarray cannot smuggle a small-order pin past the store', async () => {
	const b = new EngineSignalProvider(new InMemorySignalStore())
	const genuineU = (await b.identityKeyPair()).publicKey.subarray(1, 33)
	// Intrinsic bytes: 0x05 || u=1 (small-order). The lying
	// subarray answers the genuine u-coordinate instead.
	const smallOrder = new Uint8Array(33)
	smallOrder[0] = 0x05
	smallOrder[1] = 0x01
	const lying = new LyingSubarray(smallOrder, genuineU)

	const store = new InMemorySignalStore()
	assert.equal(await codeOf(() => store.savePeerIdentity('628222.1', lying)), 'signal/invalid-record')
	assert.equal(await store.loadPeerIdentity('628222.1'), undefined)

	// The provider bundle guard judges the same material by
	// its intrinsic bytes: a structured invalid-bundle, and
	// no session is built on the small-order identity.
	const a = new EngineSignalProvider(new InMemorySignalStore())
	const bundle = await bundleOf(b)
	bundle.identityKey = lying
	assert.equal(await codeOf(() => a.processPeerBundle('628222', bundle)), 'signal/invalid-bundle')
})

test('HB-636 add. 35: the session save guard refuses a small-order public key like the load guard', async () => {
	const genuine = await genuineSessionText()
	assert.ok(genuine)
	const record = JSON.parse(genuine)
	const entry = Object.values(record._sessions)[0]
	const smallOrder = Buffer.alloc(33)
	smallOrder[0] = 0x05
	smallOrder[1] = 0x01
	entry.indexInfo.remoteIdentityKey = smallOrder.toString('base64')
	const tampered = JSON.stringify(record)

	const store = new InMemorySignalStore()
	await store.saveSession('628222.1', genuine)
	assert.equal(await codeOf(() => store.saveSession('628222.1', tampered)), 'signal/invalid-record')
	// The healthy record is untouched by the refused save.
	assert.equal(await store.loadSession('628222.1'), genuine)
})
