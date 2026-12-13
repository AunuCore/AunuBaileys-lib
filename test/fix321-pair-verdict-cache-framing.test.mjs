// Fix 3.0.21 regression tests — HB-625 addendum 20: the key-pair
// verdict cache keyed on the bare concatenation public||private
// with no length framing. A genuine 33/32 pair cached `true`, and
// the re-split (pub[0..32], pub[32]||priv) — the identical byte
// stream — inherited the verdict although a fresh proof of that
// split fails.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'
import { isKeyPairConsistent } from '../dist/esm/signal/signal-store.js'

test('HB-625 add. 20: a cached verdict does not leak across a pub/priv re-split', async () => {
	const pair = await new EngineSignalProvider(new InMemorySignalStore()).identityKeyPair()
	assert.equal(pair.publicKey.length, 33)
	assert.equal(pair.privateKey.length, 32)

	// Prove (and cache) the genuine split.
	assert.equal(isKeyPairConsistent(pair.publicKey, pair.privateKey), true)

	// The re-split concatenates to the identical byte stream, but
	// it is a different pair: a 32-byte "public" key whose bytes
	// are the genuine public key without its last byte, and a
	// 33-byte "private" key. A fresh proof fails; the cache must
	// not answer for it.
	const resplitPublic = pair.publicKey.slice(0, 32)
	const resplitPrivate = new Uint8Array(33)
	resplitPrivate[0] = pair.publicKey[32]
	resplitPrivate.set(pair.privateKey, 1)
	assert.equal(isKeyPairConsistent(resplitPublic, resplitPrivate), false)

	// The genuine verdict is still cached and correct afterwards.
	assert.equal(isKeyPairConsistent(pair.publicKey, pair.privateKey), true)
})

test('HB-625 add. 20 control: a mismatched genuine-length pair still fails', async () => {
	const a = await new EngineSignalProvider(new InMemorySignalStore()).identityKeyPair()
	const b = await new EngineSignalProvider(new InMemorySignalStore()).identityKeyPair()
	assert.equal(isKeyPairConsistent(a.publicKey, b.privateKey), false)
	assert.equal(isKeyPairConsistent(b.publicKey, b.privateKey), true)
})
