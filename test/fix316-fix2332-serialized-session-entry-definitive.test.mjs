// fix2332 (HB-1015 addendum 136): a lawful serialized
// session entry record carrying a definitive field was
// accepted as consistent; the envelope and the map itself
// were already judged. Fully offline.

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

const withEntryField = (field, value) => {
	const parsed = JSON.parse(sessionText)
	Object.values(parsed._sessions)[0][field] = value
	return parsed
}

test('fix2332: a definitive session entry record fails', () => {
	assert.throws(() => assertSerializedSessionConsistent(withEntryField('error', 'store unavailable'), fail), /definitive refusal/)
	assert.throws(
		() => assertSerializedSessionConsistent(withEntryField('errors', [{ message: 'store unavailable' }]), fail),
		/definitive refusal/
	)
	assert.throws(() => assertSerializedSessionConsistent(withEntryField('acknowledged', false), fail), /definitive refusal/)
})

test('fix2332 control: a plain serialized session still passes', () => {
	assertSerializedSessionConsistent(JSON.parse(sessionText), fail)
})

test('fix2332 control: empty definitive fields on the entry stay lawful', () => {
	const parsed = withEntryField('error', '')
	Object.values(parsed._sessions)[0].errors = []
	Object.values(parsed._sessions)[0].acknowledged = true
	assertSerializedSessionConsistent(parsed, fail)
})

test('fix2332 contrast: an error-only entry keeps the fail verdict', () => {
	const parsed = JSON.parse(sessionText)
	const key = Object.keys(parsed._sessions)[0]
	parsed._sessions[key] = { error: 'store unavailable' }
	assert.throws(() => assertSerializedSessionConsistent(parsed, fail), Error)
})
