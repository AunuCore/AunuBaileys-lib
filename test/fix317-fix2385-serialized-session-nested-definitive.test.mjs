// fix2385 (HB-1015 addendum 137): a lawful serialized 1:1
// session record whose nested indexInfo, currentRatchet,
// ephemeralKeyPair, pendingPreKey, chain entry or chainKey
// record carried a definitive field was accepted by the
// save-boundary guard and stored. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'
import { assertSerializedSessionConsistent } from '../dist/esm/signal/signal-store.js'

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
await providerA.encryptForPeer('628222', new TextEncoder().encode('seed'))
const sessionText = await storeA.loadSession('628222.0')
assert.ok(sessionText)

const fail = (reason) => {
	throw new Error(reason)
}

const withNestedField = (mutate) => {
	const parsed = JSON.parse(sessionText)
	mutate(Object.values(parsed._sessions)[0])
	return parsed
}

const treatments = [
	['indexInfo', (entry) => { entry.indexInfo.error = 'store unavailable' }],
	['currentRatchet', (entry) => { entry.currentRatchet.errors = [{ message: 'store unavailable' }] }],
	['ephemeralKeyPair', (entry) => { entry.currentRatchet.ephemeralKeyPair.acknowledged = false }],
	['pendingPreKey', (entry) => { entry.pendingPreKey.error = 'store unavailable' }],
	['chain entry', (entry) => { Object.values(entry._chains)[0].error = 'store unavailable' }],
	['chainKey record', (entry) => { Object.values(entry._chains)[0].chainKey.acknowledged = false }]
]

for (const [label, mutate] of treatments) {
	test(`fix2385: a definitive nested ${label} record fails`, () => {
		assert.throws(() => assertSerializedSessionConsistent(withNestedField(mutate), fail), /definitive refusal/)
	})
}

test('fix2385 control: a plain serialized session still passes', () => {
	assertSerializedSessionConsistent(JSON.parse(sessionText), fail)
})

test('fix2385 control: empty definitive fields on nested records stay lawful', () => {
	const parsed = withNestedField((entry) => {
		entry.indexInfo.error = ''
		entry.currentRatchet.errors = []
		entry.pendingPreKey.acknowledged = true
	})
	assertSerializedSessionConsistent(parsed, fail)
})

test('fix2385 contrast: an error-only entry keeps the fail verdict', () => {
	const parsed = JSON.parse(sessionText)
	const key = Object.keys(parsed._sessions)[0]
	parsed._sessions[key] = { error: 'store unavailable' }
	assert.throws(() => assertSerializedSessionConsistent(parsed, fail), Error)
})
