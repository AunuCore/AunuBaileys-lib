// Fix batch 3.0.3 EXTENSION — signal cluster regressions.
//
// Covers: HB-660 add.1 (a store write that fails AFTER a successful
// decrypt must not lose the plaintext and must not be reported as
// signal/decrypt-failed: the plaintext is returned and the failure
// surfaces separately as signal/store-failed on the host seam —
// on both the 1:1 session-record write and the group sender-key
// state write).

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const enc = new TextEncoder()
const dec = new TextDecoder()

const A_ID = '628111'
const B_ID = '628222'
const GROUP = '120363001@g.us'

const signedIdByProvider = new WeakMap()
const bundleFor = async (provider, preKeyStart = 500) => {
	const identity = await provider.identityKeyPair()
	const registrationId = await provider.registrationId()
	const signedId = (signedIdByProvider.get(provider) ?? 0) + 1
	signedIdByProvider.set(provider, signedId)
	const signed = await provider.generateSignedPreKey(signedId)
	const preKeys = await provider.generatePreKeys(preKeyStart, 1)
	const first = preKeys[0]
	assert.ok(first)
	return {
		registrationId,
		identityKey: identity.publicKey,
		signedPreKey: { keyId: signed.keyId, publicKey: signed.keyPair.publicKey, signature: signed.signature },
		oneTimePreKey: { keyId: first.keyId, publicKey: first.keyPair.publicKey }
	}
}

const pairedPeers = async (storeB, optionsB = {}) => {
	const a = new EngineSignalProvider()
	const b = new EngineSignalProvider(storeB, optionsB)
	await a.processPeerBundle(B_ID, await bundleFor(b))
	await b.processPeerBundle(A_ID, await bundleFor(a, 600))
	return { a, b }
}

/** Drive a pair into msg-type steady state in both directions. */
const steadyState = async ({ a, b }) => {
	const m0 = await a.encryptForPeer(B_ID, enc.encode('first'))
	assert.equal(dec.decode(await b.decryptFromPeer(A_ID, m0.kind, m0.body)), 'first')
	const r0 = await b.encryptForPeer(A_ID, enc.encode('reply'))
	assert.equal(dec.decode(await a.decryptFromPeer(B_ID, r0.kind, r0.body)), 'reply')
}

test('HB-660 add.1: a failing session-record write after a 1:1 decrypt returns the plaintext and surfaces signal/store-failed separately', async () => {
	class FlakySessionStore extends InMemorySignalStore {
		constructor() {
			super()
			this.failSaveSession = false
		}

		async saveSession(address, serialized) {
			if (this.failSaveSession) {
				throw new Error('host session write failed (scripted)')
			}

			return super.saveSession(address, serialized)
		}
	}
	const storeB = new FlakySessionStore()
	const storeFailures = []
	const pair = await pairedPeers(storeB, { onStoreFailure: (err) => storeFailures.push(err) })
	const { a, b } = pair
	await steadyState(pair)

	storeB.failSaveSession = true
	const message = await a.encryptForPeer(B_ID, enc.encode('plaintext that must survive the store'))
	assert.equal(message.kind, 'msg')
	const plaintext = await b.decryptFromPeer(A_ID, message.kind, message.body)
	assert.equal(dec.decode(plaintext), 'plaintext that must survive the store', 'the won plaintext is returned, not discarded')
	assert.equal(storeFailures.length, 1, 'the store failure was surfaced exactly once (after one retry)')
	assert.equal(storeFailures[0].code, 'signal/store-failed')
	assert.equal(storeFailures[0].name, 'SignalError')

	// The session is undamaged: once the store recovers, traffic
	// keeps flowing in both directions.
	storeB.failSaveSession = false
	const next = await a.encryptForPeer(B_ID, enc.encode('still alive'))
	assert.equal(dec.decode(await b.decryptFromPeer(A_ID, next.kind, next.body)), 'still alive')
	const back = await b.encryptForPeer(A_ID, enc.encode('back at you'))
	assert.equal(dec.decode(await a.decryptFromPeer(B_ID, back.kind, back.body)), 'back at you')
})

test('HB-660 add.1: a failing sender-key state write after a group decrypt returns the plaintext and surfaces signal/store-failed separately', async () => {
	class FlakySenderKeyStore extends InMemorySignalStore {
		constructor() {
			super()
			this.failSaveSenderKeyState = false
		}

		async saveSenderKeyState(stateKey, state) {
			if (this.failSaveSenderKeyState) {
				throw new Error('host sender-key write failed (scripted)')
			}

			return super.saveSenderKeyState(stateKey, state)
		}
	}
	const receiverStore = new FlakySenderKeyStore()
	const storeFailures = []
	const sender = new EngineSignalProvider()
	const receiver = new EngineSignalProvider(receiverStore, { onStoreFailure: (err) => storeFailures.push(err) })
	const dist = await sender.createGroupSession(GROUP)
	await receiver.processGroupDistribution(GROUP, A_ID, dist.distributionMessage)

	const body0 = await sender.encryptForGroup(GROUP, enc.encode('group plaintext that must survive'))
	receiverStore.failSaveSenderKeyState = true
	const plaintext = await receiver.decryptFromGroup(GROUP, A_ID, body0)
	assert.equal(dec.decode(plaintext), 'group plaintext that must survive', 'the won plaintext is returned, not discarded')
	assert.equal(storeFailures.length, 1, 'the store failure was surfaced exactly once (after one retry)')
	assert.equal(storeFailures[0].code, 'signal/store-failed')
	assert.equal(storeFailures[0].name, 'SignalError')

	// The chain is undamaged: the same message redelivers against
	// the unsaved state, and the next message decrypts once the
	// store recovers.
	assert.equal(dec.decode(await receiver.decryptFromGroup(GROUP, A_ID, body0)), 'group plaintext that must survive')
	receiverStore.failSaveSenderKeyState = false
	const body1 = await sender.encryptForGroup(GROUP, enc.encode('next group message'))
	assert.equal(dec.decode(await receiver.decryptFromGroup(GROUP, A_ID, body1)), 'next group message')
})

test('HB-660 add.1 control: a genuine group decrypt failure still reports a decrypt-side code, never store-failed', async () => {
	const storeFailures = []
	const sender = new EngineSignalProvider()
	const receiver = new EngineSignalProvider(new InMemorySignalStore(), { onStoreFailure: (err) => storeFailures.push(err) })
	const dist = await sender.createGroupSession(GROUP)
	await receiver.processGroupDistribution(GROUP, A_ID, dist.distributionMessage)
	const body = await sender.encryptForGroup(GROUP, enc.encode('genuine'))
	// Corrupt INSIDE the ciphertext field, keeping the envelope
	// structurally valid: a raw byte flip on the JSON body would only
	// prove the structural guard (signal/invalid-ciphertext), while
	// this control must reach the cryptographic failure itself.
	const envelope = JSON.parse(dec.decode(body))
	const inner = Buffer.from(envelope.ciphertext, 'base64')
	inner[0] ^= 0xff
	envelope.ciphertext = inner.toString('base64')
	const corrupted = enc.encode(JSON.stringify(envelope))
	// HB-609 addendum 28 (3.0.10) reclassified group CONTENT
	// failures as signal/invalid-ciphertext (non-strike): the
	// flipped ciphertext byte fails the envelope signature. The
	// control's point stands — a cryptographic failure is never
	// reported as a store failure.
	await assert.rejects(
		() => receiver.decryptFromGroup(GROUP, A_ID, corrupted),
		(err) => err.name === 'SignalError' && err.code === 'signal/invalid-ciphertext'
	)
	assert.equal(storeFailures.length, 0, 'no store failure was fabricated for a cryptographic failure')
	// And the genuine message still decrypts afterwards.
	assert.equal(dec.decode(await receiver.decryptFromGroup(GROUP, A_ID, body)), 'genuine')
})
