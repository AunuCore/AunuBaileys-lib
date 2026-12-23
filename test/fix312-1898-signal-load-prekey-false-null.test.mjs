// fix1898 (HB-1015 addendum 65): a loadPreKey answer of
// false/null read as absent (the absent answer is
// undefined), so a stored one-time pre-key failed decrypt
// as signal/missing-pre-key. A false/null answer now
// rejects like a throw (signal/store-failed); undefined
// stays absent. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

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

const ALICE = '628111'
const BOB = '628222'

const encryptToBob = async (bob) => {
	const bundle = await bundleFor(bob)
	const alice = new EngineSignalProvider(new InMemorySignalStore())
	await alice.processPeerBundle(BOB, bundle)
	const enc = await alice.encryptForPeer(BOB, new TextEncoder().encode('halo'))
	assert.equal(enc.kind, 'pkmsg')
	return enc
}

for (const ack of [false, null]) {
	test(`fix1898: a loadPreKey answer of ${String(ack)} refuses store-failed, not missing-pre-key`, async () => {
		const bobInner = new InMemorySignalStore()
		const enc = await encryptToBob(new EngineSignalProvider(bobInner))
		const bob = new EngineSignalProvider(wrapStore(bobInner, { loadPreKey: async () => ack }))
		await assert.rejects(bob.decryptFromPeer(ALICE, enc.kind, enc.body), (err) => err.code === 'signal/store-failed')
	})
}

test('fix1898 control: a stored one-time pre-key still decrypts the pkmsg', async () => {
	const bobInner = new InMemorySignalStore()
	const bob = new EngineSignalProvider(bobInner)
	const enc = await encryptToBob(bob)
	const plain = await bob.decryptFromPeer(ALICE, enc.kind, enc.body)
	assert.equal(new TextDecoder().decode(plain), 'halo')
})
