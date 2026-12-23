// fix1855 (HB-1015 addendum 54): group-session minting rode
// the unjudged callSlot ack, so a store answering false/null
// on saveSenderKeyState issued a distribution whose own
// state never landed — a restart minted a different chain.
// The write ack is judged in callSlot (fix1851 root).
// Fully offline.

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

const GROUP = '120363000000000001@g.us'

for (const ack of [false, null]) {
	test(`fix1855: a saveSenderKeyState ack of ${String(ack)} refuses the mint`, async () => {
		const inner = new InMemorySignalStore()
		const provider = new EngineSignalProvider(wrapStore(inner, { saveSenderKeyState: async () => ack }))
		await assert.rejects(provider.createGroupSession(GROUP), (err) => err.code === 'signal/store-failed')
	})
}

test('fix1855 control: a storing store keeps the keyId across a restart', async () => {
	const inner = new InMemorySignalStore()
	const first = await new EngineSignalProvider(inner).createGroupSession(GROUP)
	const second = await new EngineSignalProvider(inner).createGroupSession(GROUP)
	assert.equal(second.keyId, first.keyId)
})
