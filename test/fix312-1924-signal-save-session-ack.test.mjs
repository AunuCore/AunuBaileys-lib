// fix1924 (HB-1015 addendum 75): a saveSession false/null
// ack let processPeerBundle resolve over a session record
// that never landed; the next encrypt failed no-session.
// Closed by the chunk-1 callSlot write-ack root (fix1851);
// this pins the bundle/encrypt outcome. Fully offline.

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

for (const ack of [false, null, Promise.resolve(false)]) {
	test(`fix1924: a saveSession ack of ${String(ack)} refuses the bundle, no phantom session`, async () => {
		const bundle = await bundleFor(new EngineSignalProvider(new InMemorySignalStore()))
		const inner = new InMemorySignalStore()
		const alice = new EngineSignalProvider(wrapStore(inner, { saveSession: async () => ack }))
		await assert.rejects(alice.processPeerBundle(BOB, bundle), (err) => err.code === 'signal/store-failed')
		await assert.rejects(alice.encryptForPeer(BOB, new Uint8Array([1, 2, 3])), (err) => err.code === 'signal/no-session')
	})
}

test('fix1924 control: a storing store forms a session that encrypts', async () => {
	const bundle = await bundleFor(new EngineSignalProvider(new InMemorySignalStore()))
	const alice = new EngineSignalProvider(new InMemorySignalStore())
	await alice.processPeerBundle(BOB, bundle)
	const frame = await alice.encryptForPeer(BOB, new Uint8Array([1, 2, 3]))
	assert.ok(frame.body.length > 0)
})
