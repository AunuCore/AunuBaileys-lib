// fix2454 (HB-1015 addendum 144): lawful identity bytes in
// Buffer form — indexInfo.baseKey, indexInfo.remoteIdentityKey,
// pendingPreKey.baseKey, currentRatchet.lastRemoteEphemeralKey
// — carrying a definitive field passed the serialized-session
// consistency guard, because deserialisation copies the bytes
// and drops the foreign field. The guard now judges the byte
// fields beside their records and fails the same way.
// Fully offline.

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

const definitiveBuffer = (value, field, fieldValue) => {
	const bytes = Buffer.from(value, 'base64')
	bytes[field] = fieldValue
	return bytes
}

const withIdentityBytes = (mutate) => {
	const parsed = JSON.parse(sessionText)
	mutate(Object.values(parsed._sessions)[0])
	return parsed
}

const treatments = [
	['indexInfo.baseKey', (entry) => { entry.indexInfo.baseKey = definitiveBuffer(entry.indexInfo.baseKey, 'error', 'store unavailable') }],
	['indexInfo.remoteIdentityKey', (entry) => { entry.indexInfo.remoteIdentityKey = definitiveBuffer(entry.indexInfo.remoteIdentityKey, 'errors', [{ message: 'store unavailable' }]) }],
	['pendingPreKey.baseKey', (entry) => { entry.pendingPreKey.baseKey = definitiveBuffer(entry.pendingPreKey.baseKey, 'acknowledged', false) }],
	['currentRatchet.lastRemoteEphemeralKey', (entry) => { entry.currentRatchet.lastRemoteEphemeralKey = definitiveBuffer(entry.currentRatchet.lastRemoteEphemeralKey, 'error', 'store unavailable') }]
]

for (const [label, mutate] of treatments) {
	test(`fix2454: definitive ${label} bytes fail consistency`, () => {
		assert.throws(() => assertSerializedSessionConsistent(withIdentityBytes(mutate), fail), /definitive refusal/)
	})
}

test('fix2454 control: a plain serialized session still passes', () => {
	assertSerializedSessionConsistent(JSON.parse(sessionText), fail)
})

test('fix2454 control: plain Buffer-form identity bytes still pass', () => {
	const parsed = withIdentityBytes((entry) => {
		entry.indexInfo.baseKey = Buffer.from(entry.indexInfo.baseKey, 'base64')
		entry.indexInfo.remoteIdentityKey = Buffer.from(entry.indexInfo.remoteIdentityKey, 'base64')
		entry.pendingPreKey.baseKey = Buffer.from(entry.pendingPreKey.baseKey, 'base64')
		entry.currentRatchet.lastRemoteEphemeralKey = Buffer.from(entry.currentRatchet.lastRemoteEphemeralKey, 'base64')
	})
	assertSerializedSessionConsistent(parsed, fail)
})

test('fix2454 control: empty definitive fields on identity bytes stay lawful', () => {
	const parsed = withIdentityBytes((entry) => {
		entry.indexInfo.baseKey = definitiveBuffer(entry.indexInfo.baseKey, 'error', '')
		entry.indexInfo.remoteIdentityKey = definitiveBuffer(entry.indexInfo.remoteIdentityKey, 'errors', [])
		entry.pendingPreKey.baseKey = definitiveBuffer(entry.pendingPreKey.baseKey, 'acknowledged', true)
	})
	assertSerializedSessionConsistent(parsed, fail)
})

test('fix2454 contrast: an unknown envelope key keeps the fail verdict', () => {
	const parsed = JSON.parse(sessionText)
	parsed.error = 'store unavailable'
	assert.throws(() => assertSerializedSessionConsistent(parsed, fail), /unknown envelope key/)
})
