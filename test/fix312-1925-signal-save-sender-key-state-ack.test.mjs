// fix1925 (HB-1015 addendum 76): a saveSenderKeyState
// false/null ack let group encryption issue a frame whose
// advanced chain iteration never persisted, so the next
// encryption reused the same message key. Closed by the
// chunk-1 callSlot write-ack root (fix1851); this pins the
// encrypt outcome. Fully offline.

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

const GROUP = '120363000000000001@g.us'

for (const ack of [false, null]) {
	test(`fix1925: a saveSenderKeyState ack of ${String(ack)} refuses group encryption, no frame`, async () => {
		const inner = new InMemorySignalStore()
		const provider = new EngineSignalProvider(wrapStore(inner, { saveSenderKeyState: async () => ack }))
		await assert.rejects(provider.createGroupSession(GROUP), (err) => err.code === 'signal/store-failed')
		await assert.rejects(provider.encryptForGroup(GROUP, new Uint8Array([4, 5, 6])), (err) => typeof err.code === 'string')
	})
}

test('fix1925 control: consecutive group encryptions never reuse a ciphertext', async () => {
	const provider = new EngineSignalProvider(new InMemorySignalStore())
	await provider.createGroupSession(GROUP)
	const first = await provider.encryptForGroup(GROUP, new Uint8Array([4, 5, 6]))
	const second = await provider.encryptForGroup(GROUP, new Uint8Array([4, 5, 6]))
	assert.notDeepEqual(second, first, 'the chain iteration advanced between encryptions')
})
