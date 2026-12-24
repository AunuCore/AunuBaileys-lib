// fix2452 (HB-660 addendum 19): a lawful stored session
// string whose nested entry, indexInfo, currentRatchet,
// ephemeralKeyPair, pendingPreKey, chain entry or chainKey
// record carried a definitive field still encrypted
// (kind=pkmsg) and answered peerSessionInfo, because
// deserialisation drops the foreign field before the load
// guard reads the record. The load guard now judges the
// parsed spelling and refuses signal/corrupt-session, and
// the shared load-domain predicate answers unknown.
// Fully offline.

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
	['pendingPreKey', (entry) => { entry.pendingPreKey.error = 'store unavailable' }],
	['chain entry', (entry) => { Object.values(entry._chains)[0].error = 'store unavailable' }],
	['chainKey record', (entry) => { Object.values(entry._chains)[0].chainKey.acknowledged = false }]
]

for (const [label, mutate] of treatments) {
	test(`fix2452: a definitive nested ${label} record refuses encrypt as corrupt-session`, async () => {
		const text = withNestedField(mutate)
		const provider = new EngineSignalProvider(wrapStore(storeA, { loadSession: async () => text }))
		await assert.rejects(
			provider.encryptForPeer(PEER, new TextEncoder().encode('hello')),
			(err) => err.code === 'signal/corrupt-session'
		)
		assert.equal(await provider.peerSessionInfo(PEER), undefined)
	})
}

test('fix2452 control: a plain stored session still encrypts and answers peerSessionInfo', async () => {
	const provider = new EngineSignalProvider(wrapStore(storeA, { loadSession: async () => sessionText }))
	const encrypted = await provider.encryptForPeer(PEER, new TextEncoder().encode('hello'))
	assert.equal(encrypted.kind, 'pkmsg')
	assert.ok(encrypted.body.length > 0)
	const info = await provider.peerSessionInfo(PEER)
	assert.ok(info)
	assert.equal(typeof info.registrationId, 'number')
})

test('fix2452 control: empty definitive fields on nested records stay lawful', async () => {
	const text = withNestedField((entry) => {
		entry.error = ''
		entry.indexInfo.errors = []
		entry.currentRatchet.acknowledged = true
	})
	const provider = new EngineSignalProvider(wrapStore(storeA, { loadSession: async () => text }))
	const encrypted = await provider.encryptForPeer(PEER, new TextEncoder().encode('hello'))
	assert.equal(encrypted.kind, 'pkmsg')
	assert.ok(await provider.peerSessionInfo(PEER))
})

test('fix2452 contrast: an error-only entry keeps corrupt-session', async () => {
	const parsed = JSON.parse(sessionText)
	const key = Object.keys(parsed._sessions)[0]
	parsed._sessions[key] = { error: 'store unavailable' }
	const provider = new EngineSignalProvider(wrapStore(storeA, { loadSession: async () => JSON.stringify(parsed) }))
	await assert.rejects(
		provider.encryptForPeer(PEER, new TextEncoder().encode('hello')),
		(err) => err.code === 'signal/corrupt-session'
	)
	assert.equal(await provider.peerSessionInfo(PEER), undefined)
})
