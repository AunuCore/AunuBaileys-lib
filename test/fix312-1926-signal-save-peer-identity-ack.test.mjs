// fix1926 (HB-1015 addendum 77): a savePeerIdentity
// false/null ack let the first bundle resolve over a TOFU
// pin that never landed, so a different identity was
// accepted next without identity-changed. Closed by the
// chunk-1 callSlot write-ack root (fix1851); this pins the
// pin outcome. Fully offline.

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

const BOB = '628222'

for (const ack of [false, null]) {
	test(`fix1926: a savePeerIdentity ack of ${String(ack)} refuses the first bundle`, async () => {
		const bundle = await bundleFor(new EngineSignalProvider(new InMemorySignalStore()))
		const inner = new InMemorySignalStore()
		const alice = new EngineSignalProvider(wrapStore(inner, { savePeerIdentity: async () => ack }))
		await assert.rejects(alice.processPeerBundle(BOB, bundle), (err) => err.code === 'signal/store-failed')
	})
}

test('fix1926 control: a landed pin refuses a different identity', async () => {
	const inner = new InMemorySignalStore()
	const first = await bundleFor(new EngineSignalProvider(new InMemorySignalStore()))
	const alice = new EngineSignalProvider(inner)
	await alice.processPeerBundle(BOB, first)
	const changed = await bundleFor(new EngineSignalProvider(new InMemorySignalStore()))
	await assert.rejects(alice.processPeerBundle(BOB, changed), (err) => err.code === 'signal/identity-changed')
})
