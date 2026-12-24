// fix2325 (HB-975 addendum 110): a lawful store method
// function carrying a definitive field constructed and was
// used as if the host had not declared that slot failed;
// fix2269 judged the store object and the hook, not the
// method functions themselves. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const requiredSlots = [
	'loadIdentity',
	'saveIdentity',
	'loadRegistrationId',
	'saveRegistrationId',
	'loadPreKey',
	'savePreKey',
	'removePreKey',
	'preKeyIds',
	'loadSignedPreKey',
	'saveSignedPreKey',
	'loadSession',
	'saveSession',
	'loadPeerIdentity',
	'savePeerIdentity',
	'loadSenderKeyState',
	'saveSenderKeyState'
]

const optionalSlots = [
	'signedPreKeyIds',
	'sessionAddresses',
	'peerIdentityIds',
	'removeSession',
	'removePeerIdentity',
	'loadPreKeyHighWater',
	'savePreKeyHighWater',
	'loadRetiredSenderKeyIds',
	'saveRetiredSenderKeyIds',
	'loadGroupSenderKeyHolders',
	'saveGroupSenderKeyHolders',
	'loadSessionPruneTombstones',
	'saveSessionPruneTombstones',
	'senderKeyStateKeys',
	'saveMessageSecret',
	'loadMessageSecret',
	'removeMessageSecret',
	'listIds'
]

const withField = (field, value) => {
	const method = async () => undefined
	method[field] = value
	return method
}

for (const slot of requiredSlots) {
	test(`fix2325: a required store.${slot} function with a definitive error refuses invalid-argument`, () => {
		const store = new InMemorySignalStore()
		store[slot] = withField('error', 'store unavailable')
		assert.throws(() => new EngineSignalProvider(store), (err) => err.code === 'signal/invalid-argument')
	})
}

for (const slot of optionalSlots) {
	test(`fix2325: an optional store.${slot} function with definitive errors refuses invalid-argument`, () => {
		const store = new InMemorySignalStore()
		store[slot] = withField('errors', [{ message: 'store unavailable' }])
		assert.throws(() => new EngineSignalProvider(store), (err) => err.code === 'signal/invalid-argument')
	})
}

test('fix2325: a store method with acknowledged false refuses invalid-argument', () => {
	const store = new InMemorySignalStore()
	store.loadIdentity = withField('acknowledged', false)
	assert.throws(() => new EngineSignalProvider(store), (err) => err.code === 'signal/invalid-argument')
	const optional = new InMemorySignalStore()
	optional.listIds = withField('acknowledged', false)
	assert.throws(() => new EngineSignalProvider(optional), (err) => err.code === 'signal/invalid-argument')
})

test('fix2325 control: plain store methods still construct and serve identity', async () => {
	const provider = new EngineSignalProvider(new InMemorySignalStore())
	assert.equal((await provider.identityKeyPair()).publicKey.length, 33)
})

test('fix2325 control: empty definitive fields on a method stay lawful', async () => {
	const store = new InMemorySignalStore()
	const method = store.loadIdentity.bind(store)
	method.error = ''
	method.errors = []
	method.acknowledged = true
	store.loadIdentity = method
	const provider = new EngineSignalProvider(store)
	assert.equal((await provider.identityKeyPair()).publicKey.length, 33)
})

test('fix2325 contrast: an error-only method slot keeps invalid-argument', () => {
	const store = new InMemorySignalStore()
	store.loadIdentity = { error: 'store unavailable' }
	assert.throws(() => new EngineSignalProvider(store), (err) => err.code === 'signal/invalid-argument')
})
