// fix2386 (HB-625 addendum 41): a lawful fail callback
// carrying a definitive field was accepted by all four
// consistency guards and invoked on the failure path; an
// error-only callback escaped as a raw TypeError. The
// tainted callback now refuses structured before any guard
// runs, and is never invoked. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'
import {
	assertKeyPairConsistent,
	assertSenderKeyStateConsistent,
	assertSerializedSessionConsistent,
	assertSignedPreKeySignatureConsistent
} from '../dist/esm/signal/signal-store.js'

const signing = await new EngineSignalProvider().identityKeyPair()

const lawfulState = () => ({
	keyId: 1,
	iteration: 5,
	chainKey: new Uint8Array(32).fill(11),
	signingPublicKey: signing.publicKey,
	signingPrivateKey: signing.privateKey,
	skippedMessageKeys: [{ iteration: 2, messageKey: new Uint8Array(32).fill(12) }]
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
await providerA.encryptForPeer('628222', new TextEncoder().encode('seed'))
const sessionText = await storeA.loadSession('628222.0')
assert.ok(sessionText)

let invoked = 0
const definitiveFail = (field, value) => {
	const fail = (reason) => {
		invoked += 1
		throw new Error(reason)
	}
	fail[field] = value
	return fail
}

const isDefinitiveRefusal = (err) => err.code === 'signal/invalid-record' && /definitive refusal/.test(err.message)

test('fix2386: a definitive fail callback refuses at the sender-key guard, uninvoked', () => {
	invoked = 0
	assert.throws(() => assertSenderKeyStateConsistent(lawfulState(), definitiveFail('error', 'store unavailable')), isDefinitiveRefusal)
	assert.equal(invoked, 0)
})

test('fix2386: a definitive fail callback refuses at the key-pair guard, uninvoked', () => {
	invoked = 0
	assert.throws(
		() => assertKeyPairConsistent(signing.publicKey, signing.privateKey, definitiveFail('acknowledged', false), 'identity'),
		isDefinitiveRefusal
	)
	assert.equal(invoked, 0)
})

test('fix2386: a definitive fail callback refuses at the signed-pre-key guard, uninvoked', () => {
	invoked = 0
	assert.throws(
		() =>
			assertSignedPreKeySignatureConsistent(
				signing.publicKey,
				new Uint8Array(64).fill(3),
				undefined,
				definitiveFail('errors', [{ message: 'store unavailable' }])
			),
		isDefinitiveRefusal
	)
	assert.equal(invoked, 0)
})

test('fix2386: a definitive fail callback refuses at the serialized-session guard, uninvoked', () => {
	invoked = 0
	assert.throws(
		() => assertSerializedSessionConsistent(JSON.parse(sessionText), definitiveFail('error', 'store unavailable')),
		isDefinitiveRefusal
	)
	assert.equal(invoked, 0)
})

test('fix2386 control: a plain fail callback still passes every guard', () => {
	const fail = (reason) => {
		throw new Error(reason)
	}
	assertSenderKeyStateConsistent(lawfulState(), fail)
	assertKeyPairConsistent(signing.publicKey, signing.privateKey, fail, 'identity')
	assertSignedPreKeySignatureConsistent(signing.publicKey, new Uint8Array(64).fill(3), undefined, fail)
	assertSerializedSessionConsistent(JSON.parse(sessionText), fail)
})

test('fix2386 control: empty definitive fields on the callback stay lawful', () => {
	assertSenderKeyStateConsistent(lawfulState(), definitiveFail('error', ''))
	assertKeyPairConsistent(signing.publicKey, signing.privateKey, definitiveFail('acknowledged', true), 'identity')
})

test('fix2386 contrast: an error-only callback keeps a structured verdict, not a raw TypeError', () => {
	assert.throws(() => assertSenderKeyStateConsistent(lawfulState(), { error: 'store unavailable' }), isDefinitiveRefusal)
	assert.throws(() => assertSerializedSessionConsistent(JSON.parse(sessionText), { error: 'store unavailable' }), isDefinitiveRefusal)
})
