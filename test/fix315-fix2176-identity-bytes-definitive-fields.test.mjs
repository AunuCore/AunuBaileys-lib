// fix2176 (HB-1015 addendum 119): a stored identity whose
// publicKey or privateKey bytes carried a definitive field
// (a non-empty error, or acknowledged:false) was accepted
// as the installation identity — every session and bundle
// stood on a read the store declared failed. The identity
// guard now judges the nested bytes like the top-level
// record. Fully offline.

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

const withDefinitive = (bytes, field) => {
	const answer = new Uint8Array(bytes)
	if (field === 'error') answer.error = 'store unavailable'
	else answer.acknowledged = false
	return answer
}

const providerWithIdentity = async (mutate) => {
	const store = new InMemorySignalStore()
	const identity = await new EngineSignalProvider(store).identityKeyPair()
	const provider = new EngineSignalProvider(wrapStore(store, {
		loadIdentity: async () => mutate(identity)
	}))
	return { provider, identity }
}

for (const half of ['publicKey', 'privateKey']) {
	for (const field of ['error', 'acknowledged']) {
		test(`fix2176: identity ${half} bytes with a definitive ${field} field refuse corrupt-identity`, async () => {
			const { provider } = await providerWithIdentity((identity) => ({
				...identity,
				[half]: withDefinitive(identity[half], field)
			}))
			await assert.rejects(provider.identityKeyPair(), (err) => err.code === 'signal/corrupt-identity')
		})
	}
}

test('fix2176 control: a plain stored identity still loads as itself', async () => {
	const { provider, identity } = await providerWithIdentity((stored) => stored)
	const loaded = await provider.identityKeyPair()
	assert.deepEqual(loaded.publicKey, identity.publicKey)
})

test('fix2176 contrast: an error-only publicKey still refuses corrupt-identity', async () => {
	const { provider } = await providerWithIdentity((identity) => ({
		...identity,
		publicKey: { error: 'store unavailable' }
	}))
	await assert.rejects(provider.identityKeyPair(), (err) => err.code === 'signal/corrupt-identity')
})
