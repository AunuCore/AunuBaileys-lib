// fix1857 (HB-1015 addendum 56): the post-decrypt one-time
// pre-key removal rode the unjudged callSlot ack, so a store
// answering false/null on removePreKey kept the consumed
// key and the onStoreFailure seam never fired. The write
// ack is judged in callSlot (fix1851 root), so the removal
// failure takes the seam path like a throw. Fully offline.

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

const ALICE = '628111'
const BOB = '628222'

for (const ack of [false, null]) {
	test(`fix1857: a removePreKey ack of ${String(ack)} fires the store-failure seam`, async () => {
		const bobInner = new InMemorySignalStore()
		let seam = 0
		const bob = new EngineSignalProvider(wrapStore(bobInner, { removePreKey: async () => ack }), {
			onStoreFailure: () => {
				seam += 1
			}
		})
		const bundle = await bundleFor(bob)
		const alice = new EngineSignalProvider(new InMemorySignalStore())
		await alice.processPeerBundle(BOB, bundle)
		const enc = await alice.encryptForPeer(BOB, new TextEncoder().encode('halo'))
		assert.equal(enc.kind, 'pkmsg')
		const plain = await bob.decryptFromPeer(ALICE, enc.kind, enc.body)
		assert.equal(new TextDecoder().decode(plain), 'halo', 'the plaintext still lands')
		assert.ok(seam >= 1, 'the refused removal surfaces on the seam')
		assert.ok((await bobInner.preKeyIds()).includes(bundle.oneTimePreKey.keyId), 'the key the store refused to remove is still stored')
	})
}

test('fix1857 control: a removing store consumes the one-time pre-key silently', async () => {
	const bobInner = new InMemorySignalStore()
	let seam = 0
	const bob = new EngineSignalProvider(bobInner, {
		onStoreFailure: () => {
			seam += 1
		}
	})
	const bundle = await bundleFor(bob)
	const alice = new EngineSignalProvider(new InMemorySignalStore())
	await alice.processPeerBundle(BOB, bundle)
	const enc = await alice.encryptForPeer(BOB, new TextEncoder().encode('halo'))
	const plain = await bob.decryptFromPeer(ALICE, enc.kind, enc.body)
	assert.equal(new TextDecoder().decode(plain), 'halo')
	assert.equal(seam, 0)
	assert.ok(!(await bobInner.preKeyIds()).includes(bundle.oneTimePreKey.keyId), 'the consumed key is gone')
})
