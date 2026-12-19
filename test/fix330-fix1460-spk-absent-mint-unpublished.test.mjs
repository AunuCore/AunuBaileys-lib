// fix330-fix1460 — HB-976 addendum 4: a mint that installs a
// new current signed pre-key did not always mark it
// unpublished. Facet A: a partial restore (stored identity,
// signed pre-key gone) minted at bootstrap without the flag,
// so the first bundle reported signedPreKeyChanged=false and
// the upload path could skip publishing the replacement while
// the server still advertised the lost key. Facet B: a
// rotation whose first bundle threw after the mint reported
// false on the next bundle (differsFromLastBundle cannot
// speak before any bundle settles). Every current-installing
// mint now marks unpublished until settlement.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

test('HB-976 add. 4 facet A: partial-restore bootstrap mint reports changed on the first bundle', async () => {
	const donor = new EngineSignalProvider(new InMemorySignalStore())
	const identity = await donor.identityKeyPair()
	const registrationId = await donor.registrationId()

	// Partial restore: identity + registration survive, the
	// signed pre-key slot is empty.
	const store = new InMemorySignalStore()
	await store.saveIdentity(identity)
	await store.saveRegistrationId(registrationId)
	const provider = new EngineSignalProvider(store)

	const bundle = await provider.ownPreKeyBundle({ oneTimeCount: 0 })
	assert.equal(bundle.signedPreKeyChanged, true, 'the replacement signed pre-key is unpublished until this bundle settles it')

	const settled = await provider.ownPreKeyBundle({ oneTimeCount: 0 })
	assert.equal(settled.signedPreKeyChanged, false, 'settlement clears the unpublished signal')
})

test('HB-976 add. 4: a fresh identity first bundle keeps the pre-existing false verdict', async () => {
	const provider = new EngineSignalProvider(new InMemorySignalStore())
	const bundle = await provider.ownPreKeyBundle({ oneTimeCount: 0 })
	assert.equal(bundle.signedPreKeyChanged, false, 'no earlier bundle ever advertised a key for a fresh identity')
})

test('HB-976 add. 4 facet B: a rotation whose bundle throws still reports changed next time', async () => {
	const store = new InMemorySignalStore()
	const provider = new EngineSignalProvider(store)
	await provider.identityKeyPair()

	const rawIds = store.preKeyIds.bind(store)
	let failOnce = true
	store.preKeyIds = async () => {
		if (failOnce) {
			failOnce = false
			throw new Error('store flake')
		}
		return rawIds()
	}

	await assert.rejects(
		() => provider.ownPreKeyBundle({ oneTimeCount: 1, rotateSignedPreKey: true }),
		'the rotating bundle fails after its mint'
	)
	const rotated = await store.loadSignedPreKey()
	assert.ok(rotated !== undefined && rotated.keyId > 1, 'the rotation mint landed')

	const next = await provider.ownPreKeyBundle({ oneTimeCount: 0 })
	assert.equal(next.signedPreKey.keyId, rotated.keyId)
	assert.equal(next.signedPreKeyChanged, true, 'the unpublished rotation still reports changed')
})
