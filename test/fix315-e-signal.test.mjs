// fix315-e-signal.test.mjs — 3.0.15 regression tests (heartbeat
// run-2556, signal focus):
// - HB-967 add. 3: the seed-heal was not atomic. A transient
//   store fault mid-heal (signed-pre-key re-mint, or the
//   registration-id save after the identity save) stranded the
//   seed identity beside the replaced identity's sessions and
//   peer pins, and a retry of the same seed resolved as a no-op
//   because no divergence remained — the corpses were sealed in
//   and peer decrypts failed permanently instead of taking the
//   no-session recovery path. The heal now rolls both values
//   back on failure (the HB-863 reseed discipline), so a retry
//   sees the divergence again and runs the whole heal.
// Fully offline; in-memory stores only.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const dec = new TextDecoder()
const enc = new TextEncoder()

const freshSeed = async () => {
	const provider = new EngineSignalProvider(new InMemorySignalStore())
	return { identity: await provider.identityKeyPair(), registrationId: await provider.registrationId() }
}

// Alice (stored identity A) with an established session to Bob.
const established = async () => {
	const storeA = new InMemorySignalStore()
	const alice = new EngineSignalProvider(storeA)
	await alice.identityKeyPair()
	const bob = new EngineSignalProvider(new InMemorySignalStore())
	const bobId = await bob.identityKeyPair()
	const bundle = await bob.ownPreKeyBundle({ oneTimeCount: 1 })
	await alice.processPeerBundle('bob', {
		registrationId: await bob.registrationId(),
		identityKey: bobId.publicKey,
		signedPreKey: {
			keyId: bundle.signedPreKey.keyId,
			publicKey: bundle.signedPreKey.keyPair.publicKey,
			signature: bundle.signedPreKey.signature
		},
		oneTimePreKey: { keyId: bundle.preKeys[0].keyId, publicKey: bundle.preKeys[0].keyPair.publicKey }
	})
	const m1 = await alice.encryptForPeer('bob', enc.encode('m1'))
	assert.equal(dec.decode(await bob.decryptFromPeer('alice', m1.kind, m1.body)), 'm1')
	return { storeA, bob }
}

const armFaultOnce = (store, method) => {
	const original = store[method].bind(store)
	let armed = true
	store[method] = async (...args) => {
		if (armed) {
			armed = false
			throw new Error('transient store fault')
		}
		return original(...args)
	}
}

const healScenario = async (faultMethod) => {
	const { storeA, bob } = await established()
	const seedB = await freshSeed()
	if (faultMethod) armFaultOnce(storeA, faultMethod)
	const alice2 = new EngineSignalProvider(storeA)
	const first = await alice2.seedIdentity(seedB).then(
		() => 'ok',
		(err) => `err:${err.code}`
	)
	// The retry of the same seed must complete the heal, not
	// resolve as a no-op over the corpses.
	await alice2.seedIdentity(seedB)
	const sessions = (await storeA.sessionAddresses()).length
	const pins = (await storeA.peerIdentityIds()).length
	const served = await alice2.identityKeyPair()
	assert.deepEqual([...served.publicKey], [...seedB.identity.publicKey])
	const m2 = await bob.encryptForPeer('alice', enc.encode('m2'))
	const decrypt = await alice2.decryptFromPeer('bob', m2.kind, m2.body).then(
		() => 'ok',
		(err) => `err:${err.code}`
	)
	return { first, sessions, pins, decrypt }
}

test('HB-967 add. 3: fault at the signed-pre-key re-mint rolls the heal back for retry', async () => {
	const result = await healScenario('saveSignedPreKey')
	assert.equal(result.first, 'err:signal/prekey-failed')
	assert.equal(result.sessions, 0)
	assert.equal(result.pins, 0)
	assert.equal(result.decrypt, 'err:signal/no-session')
})

test('HB-967 add. 3: fault at the registration-id save rolls the heal back for retry', async () => {
	const result = await healScenario('saveRegistrationId')
	assert.equal(result.first, 'err:signal/store-failed')
	assert.equal(result.sessions, 0)
	assert.equal(result.pins, 0)
	assert.equal(result.decrypt, 'err:signal/no-session')
})

test('HB-967 add. 3: heal without a fault still sweeps sessions and pins (control)', async () => {
	const result = await healScenario(undefined)
	assert.equal(result.first, 'ok')
	assert.equal(result.sessions, 0)
	assert.equal(result.pins, 0)
	assert.equal(result.decrypt, 'err:signal/no-session')
})
