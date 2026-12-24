// fix2455 (HB-1015 addendum 145): lawful ratchet bytes in
// Buffer form — currentRatchet.rootKey,
// ephemeralKeyPair.pubKey/privKey, chain chainKey.key —
// carrying a definitive field passed the serialized-session
// consistency guard, because deserialisation copies the
// bytes and drops the foreign field. The guard now judges
// the byte fields beside their records and fails the same
// way. Fully offline.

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

const withRatchetBytes = (mutate) => {
	const parsed = JSON.parse(sessionText)
	mutate(Object.values(parsed._sessions)[0])
	return parsed
}

const chainWithKey = (entry) => Object.values(entry._chains).find((chain) => chain.chainKey.key)

const treatments = [
	['currentRatchet.rootKey', (entry) => { entry.currentRatchet.rootKey = definitiveBuffer(entry.currentRatchet.rootKey, 'error', 'store unavailable') }],
	['ephemeralKeyPair.pubKey', (entry) => { const pair = entry.currentRatchet.ephemeralKeyPair; pair.pubKey = definitiveBuffer(pair.pubKey, 'errors', [{ message: 'store unavailable' }]) }],
	['ephemeralKeyPair.privKey', (entry) => { const pair = entry.currentRatchet.ephemeralKeyPair; pair.privKey = definitiveBuffer(pair.privKey, 'acknowledged', false) }],
	['chainKey.key', (entry) => { const chain = chainWithKey(entry); chain.chainKey.key = definitiveBuffer(chain.chainKey.key, 'error', 'store unavailable') }]
]

for (const [label, mutate] of treatments) {
	test(`fix2455: definitive ${label} bytes fail consistency`, () => {
		assert.throws(() => assertSerializedSessionConsistent(withRatchetBytes(mutate), fail), /definitive refusal/)
	})
}

test('fix2455 control: a plain serialized session still passes', () => {
	assertSerializedSessionConsistent(JSON.parse(sessionText), fail)
})

test('fix2455 control: plain Buffer-form ratchet bytes still pass', () => {
	const parsed = withRatchetBytes((entry) => {
		entry.currentRatchet.rootKey = Buffer.from(entry.currentRatchet.rootKey, 'base64')
		const pair = entry.currentRatchet.ephemeralKeyPair
		pair.pubKey = Buffer.from(pair.pubKey, 'base64')
		pair.privKey = Buffer.from(pair.privKey, 'base64')
		const chain = chainWithKey(entry)
		chain.chainKey.key = Buffer.from(chain.chainKey.key, 'base64')
	})
	assertSerializedSessionConsistent(parsed, fail)
})

test('fix2455 control: empty definitive fields on ratchet bytes stay lawful', () => {
	const parsed = withRatchetBytes((entry) => {
		entry.currentRatchet.rootKey = definitiveBuffer(entry.currentRatchet.rootKey, 'error', '')
		const pair = entry.currentRatchet.ephemeralKeyPair
		pair.pubKey = definitiveBuffer(pair.pubKey, 'errors', [])
		pair.privKey = definitiveBuffer(pair.privKey, 'acknowledged', true)
	})
	assertSerializedSessionConsistent(parsed, fail)
})

test('fix2455 contrast: an unknown envelope key keeps the fail verdict', () => {
	const parsed = JSON.parse(sessionText)
	parsed.error = 'store unavailable'
	assert.throws(() => assertSerializedSessionConsistent(parsed, fail), /unknown envelope key/)
})
