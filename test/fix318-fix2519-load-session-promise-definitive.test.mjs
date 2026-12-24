// fix2519 (HB-660 addendum 21): a lawful stored 1:1 session
// inside a Promise carrying a definitive field still
// encrypted, because callSlot judged only the settled
// answer. The container is now judged too and refuses
// signal/store-failed like the error-only record. Fully
// offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const PEER = '628222'
const wrapStore = (inner, overrides) => new Proxy(inner, {
	get(target, prop) {
		if (prop in overrides) return overrides[prop]
		const value = target[prop]
		return typeof value === 'function' ? value.bind(target) : value
	}
})

const SPELLINGS = [
	['error', { error: 'store unavailable' }],
	['errors', { errors: [{ message: 'store unavailable' }] }],
	['acknowledged-false', { acknowledged: false }]
]
const definitivePromise = (value, fields) => Object.assign(Promise.resolve(value), fields)

const storeA = new InMemorySignalStore()
const storeB = new InMemorySignalStore()
const providerA = new EngineSignalProvider(storeA)
const providerB = new EngineSignalProvider(storeB)
const bundle = await providerB.ownPreKeyBundle({ oneTimeCount: 1 })
await providerA.processPeerBundle(PEER, {
	registrationId: await providerB.registrationId(),
	identityKey: (await providerB.identityKeyPair()).publicKey,
	signedPreKey: { keyId: bundle.signedPreKey.keyId, publicKey: bundle.signedPreKey.keyPair.publicKey, signature: bundle.signedPreKey.signature },
	oneTimePreKey: { keyId: bundle.preKeys[0].keyId, publicKey: bundle.preKeys[0].keyPair.publicKey }
})
await providerA.encryptForPeer(PEER, new TextEncoder().encode('seed'))
const sessionText = await storeA.loadSession('628222.0')
assert.ok(sessionText)

for (const [label, fields] of SPELLINGS) {
	test(`fix2519: loadSession in a definitive ${label} Promise refuses store-failed`, async () => {
		const provider = new EngineSignalProvider(wrapStore(storeA, {
			loadSession: () => definitivePromise(sessionText, fields)
		}))
		await assert.rejects(
			provider.encryptForPeer(PEER, new TextEncoder().encode('hello')),
			(err) => err.code === 'signal/store-failed'
		)
	})
}

test('fix2519 control: a plain Promise session still encrypts', async () => {
	const provider = new EngineSignalProvider(wrapStore(storeA, {
		loadSession: () => Promise.resolve(sessionText)
	}))
	const encrypted = await provider.encryptForPeer(PEER, new TextEncoder().encode('hello'))
	assert.equal(encrypted.kind, 'pkmsg')
	assert.ok(encrypted.body.length > 0)
})

test('fix2519 control: empty definitive fields on the Promise stay lawful', async () => {
	const provider = new EngineSignalProvider(wrapStore(storeA, {
		loadSession: () => definitivePromise(sessionText, { error: '', errors: [], acknowledged: true })
	}))
	const encrypted = await provider.encryptForPeer(PEER, new TextEncoder().encode('hello'))
	assert.equal(encrypted.kind, 'pkmsg')
})

test('fix2519 contrast: an error-only record keeps store-failed', async () => {
	const provider = new EngineSignalProvider(wrapStore(storeA, {
		loadSession: async () => ({ error: 'store unavailable' })
	}))
	await assert.rejects(
		provider.encryptForPeer(PEER, new TextEncoder().encode('hello')),
		(err) => err.code === 'signal/store-failed'
	)
})
