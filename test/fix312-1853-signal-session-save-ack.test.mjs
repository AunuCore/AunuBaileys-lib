// fix1853 (HB-1015 addendum 52): processPeerBundle rode the
// unjudged callSlot ack, so a store answering false/null on
// saveSession reported a formed session whose record never
// landed. The write ack is judged in callSlot (fix1851
// root). Fully offline.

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
	test(`fix1853: a saveSession ack of ${String(ack)} refuses the bundle`, async () => {
		const bundle = await bundleFor(new EngineSignalProvider(new InMemorySignalStore()))
		const inner = new InMemorySignalStore()
		const alice = new EngineSignalProvider(wrapStore(inner, { saveSession: async () => ack }))
		await assert.rejects(alice.processPeerBundle(BOB, bundle), (err) => err.code === 'signal/store-failed')
		assert.equal(await alice.peerSessionInfo(BOB), undefined, 'no session stands over an unwritten record')
	})
}

test('fix1853 control: a storing store forms the session', async () => {
	const bundle = await bundleFor(new EngineSignalProvider(new InMemorySignalStore()))
	const alice = new EngineSignalProvider(new InMemorySignalStore())
	await alice.processPeerBundle(BOB, bundle)
	assert.ok(await alice.peerSessionInfo(BOB))
})
