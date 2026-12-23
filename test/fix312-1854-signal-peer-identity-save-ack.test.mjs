// fix1854 (HB-1015 addendum 53): the TOFU pin commit rode
// the unjudged callSlot ack, so a store answering false/null
// on savePeerIdentity never landed the pin — after a restart
// a different identity was accepted as first-use. The write
// ack is judged in callSlot (fix1851 root). Fully offline.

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
	test(`fix1854: a savePeerIdentity ack of ${String(ack)} refuses the bundle`, async () => {
		const bundle = await bundleFor(new EngineSignalProvider(new InMemorySignalStore()))
		const inner = new InMemorySignalStore()
		const alice = new EngineSignalProvider(wrapStore(inner, { savePeerIdentity: async () => ack }))
		await assert.rejects(alice.processPeerBundle(BOB, bundle), (err) => err.code === 'signal/store-failed')
	})
}

test('fix1854 control: a landed pin refuses a changed identity after restart', async () => {
	const inner = new InMemorySignalStore()
	const first = await bundleFor(new EngineSignalProvider(new InMemorySignalStore()))
	await new EngineSignalProvider(inner).processPeerBundle(BOB, first)
	const changed = await bundleFor(new EngineSignalProvider(new InMemorySignalStore()))
	await assert.rejects(
		new EngineSignalProvider(inner).processPeerBundle(BOB, changed),
		(err) => err.code === 'signal/identity-changed'
	)
})
