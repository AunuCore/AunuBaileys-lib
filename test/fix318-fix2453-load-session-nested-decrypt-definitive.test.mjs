// fix2453 (HB-660 addendum 20): a lawful receiver session
// string whose nested entry, indexInfo, currentRatchet,
// ephemeralKeyPair, chain entry or chainKey record carried
// a definitive field still decrypted the plaintext,
// because deserialisation drops the foreign field before
// the load guard reads the record. The load guard now
// judges the parsed spelling and refuses
// signal/corrupt-session. (A receiver entry carries no
// pendingPreKey; that arm is fix2452's.) Fully offline.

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

const storeA = new InMemorySignalStore()
const storeB = new InMemorySignalStore()
const providerA = new EngineSignalProvider(storeA)
const providerB = new EngineSignalProvider(storeB)
const bundle = await providerB.ownPreKeyBundle({ oneTimeCount: 1 })
await providerA.processPeerBundle('628222', {
	registrationId: await providerB.registrationId(),
	identityKey: (await providerB.identityKeyPair()).publicKey,
	signedPreKey: { keyId: bundle.signedPreKey.keyId, publicKey: bundle.signedPreKey.keyPair.publicKey, signature: bundle.signedPreKey.signature },
	oneTimePreKey: { keyId: bundle.preKeys[0].keyId, publicKey: bundle.preKeys[0].keyPair.publicKey }
})
const seed = await providerA.encryptForPeer('628222', new TextEncoder().encode('seed'))
assert.equal(new TextDecoder().decode(await providerB.decryptFromPeer('628111', seed.kind, seed.body)), 'seed')
const second = await providerA.encryptForPeer('628222', new TextEncoder().encode('second'))
const sessionText = await storeB.loadSession('628111.0')
assert.ok(sessionText)

const withNestedField = (mutate) => {
	const parsed = JSON.parse(sessionText)
	mutate(Object.values(parsed._sessions)[0])
	return JSON.stringify(parsed)
}

const treatments = [
	['entry', (entry) => { entry.error = 'store unavailable' }],
	['indexInfo', (entry) => { entry.indexInfo.error = 'store unavailable' }],
	['currentRatchet', (entry) => { entry.currentRatchet.errors = [{ message: 'store unavailable' }] }],
	['ephemeralKeyPair', (entry) => { entry.currentRatchet.ephemeralKeyPair.acknowledged = false }],
	['chain entry', (entry) => { Object.values(entry._chains)[0].error = 'store unavailable' }],
	['chainKey record', (entry) => { Object.values(entry._chains)[0].chainKey.acknowledged = false }]
]

for (const [label, mutate] of treatments) {
	test(`fix2453: a definitive nested ${label} record refuses decrypt as corrupt-session`, async () => {
		const text = withNestedField(mutate)
		const provider = new EngineSignalProvider(wrapStore(storeB, { loadSession: async () => text }))
		await assert.rejects(
			provider.decryptFromPeer('628111', second.kind, second.body),
			(err) => err.code === 'signal/corrupt-session'
		)
	})
}

test('fix2453 control: a plain receiver session still decrypts', async () => {
	const provider = new EngineSignalProvider(wrapStore(storeB, { loadSession: async () => sessionText }))
	const plain = await provider.decryptFromPeer('628111', second.kind, second.body)
	assert.equal(new TextDecoder().decode(plain), 'second')
})

test('fix2453 control: empty definitive fields on nested records stay lawful', async () => {
	const text = withNestedField((entry) => {
		entry.error = ''
		entry.indexInfo.errors = []
		entry.currentRatchet.acknowledged = true
	})
	const provider = new EngineSignalProvider(wrapStore(storeB, { loadSession: async () => text }))
	const plain = await provider.decryptFromPeer('628111', second.kind, second.body)
	assert.equal(new TextDecoder().decode(plain), 'second')
})

test('fix2453 contrast: an error-only entry keeps corrupt-session', async () => {
	const parsed = JSON.parse(sessionText)
	const key = Object.keys(parsed._sessions)[0]
	parsed._sessions[key] = { error: 'store unavailable' }
	const provider = new EngineSignalProvider(wrapStore(storeB, { loadSession: async () => JSON.stringify(parsed) }))
	await assert.rejects(
		provider.decryptFromPeer('628111', second.kind, second.body),
		(err) => err.code === 'signal/corrupt-session'
	)
})
