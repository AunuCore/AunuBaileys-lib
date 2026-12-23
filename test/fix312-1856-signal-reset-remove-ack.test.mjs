// fix1856 (HB-1015 addendum 55): resetPeer rode the unjudged
// callSlot ack, so a store answering false/null on
// removeSession/removePeerIdentity reported a successful
// reset while the session and pin stood. The write ack is
// judged in callSlot (fix1851 root). Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

// A host store delegating to the memory store, with named
// slots overridden to answer a refusing ack without writing.
const wrapStore = (inner, overrides) => new Proxy(inner, {
	get(target, prop) {
		if (prop in overrides) return overrides[prop]
		const value = target[prop]
		return typeof value === 'function' ? value.bind(target) : value
	}
})

const bundleFor = async (provider) => {
	const identity = await provider.identityKeyPair()
	const registrationId = await provider.registrationId()
	const signed = await provider.generateSignedPreKey(1)
	const preKeys = await provider.generatePreKeys(1, 1)
	return {
		registrationId,
		identityKey: identity.publicKey,
		signedPreKey: { keyId: signed.keyId, publicKey: signed.keyPair.publicKey, signature: signed.signature },
		oneTimePreKey: { keyId: preKeys[0].keyId, publicKey: preKeys[0].keyPair.publicKey }
	}
}

const BOB = '628222'

for (const ack of [false, null]) {
	test(`fix1856: removal acks of ${String(ack)} refuse the reset and the session stands`, async () => {
		const bundle = await bundleFor(new EngineSignalProvider(new InMemorySignalStore()))
		const inner = new InMemorySignalStore()
		let refuse = false
		const alice = new EngineSignalProvider(wrapStore(inner, {
			removeSession: async (...args) => (refuse ? ack : inner.removeSession(...args)),
			removePeerIdentity: async (...args) => (refuse ? ack : inner.removePeerIdentity(...args))
		}))
		await alice.processPeerBundle(BOB, bundle)
		assert.ok(await alice.peerSessionInfo(BOB))
		refuse = true
		await assert.rejects(alice.resetPeer(BOB), (err) => err.code === 'signal/store-failed')
		assert.ok(await alice.peerSessionInfo(BOB), 'the unremoved session is still there')
	})
}

test('fix1856 control: a removing store resets the peer', async () => {
	const bundle = await bundleFor(new EngineSignalProvider(new InMemorySignalStore()))
	const alice = new EngineSignalProvider(new InMemorySignalStore())
	await alice.processPeerBundle(BOB, bundle)
	await alice.resetPeer(BOB)
	assert.equal(await alice.peerSessionInfo(BOB), undefined)
})
