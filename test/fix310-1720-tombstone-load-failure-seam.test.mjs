// fix1720 (HB-627 addendum 34): a tombstone slot load failure was
// swallowed whole — classification answered from an empty map, so a
// never-delivered pruned-chain message read as replayed-message
// instead of corrupt-skipped-key for as long as the store fault
// lasted, with no seam call anywhere. The load failure now seams
// noteStoreFailure once per address per failure episode.
import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const PEER_B = '628222'
const PEER_A = '628111'
const enc = (s) => new TextEncoder().encode(s)

const codeOf = (err) => (err && typeof err.code === 'string' ? err.code : `NONE:${err?.constructor?.name ?? typeof err}`)
const settle = async (promise) => {
	try {
		return { ok: true, value: await promise }
	} catch (err) {
		return { ok: false, code: codeOf(err) }
	}
}

const bundleFor = async (provider, preKeyStart = 1) => {
	const identity = await provider.identityKeyPair()
	const registrationId = await provider.registrationId()
	const signed = await provider.generateSignedPreKey(1)
	const preKeys = await provider.generatePreKeys(preKeyStart, 1)
	const first = preKeys[0]
	return {
		registrationId,
		identityKey: identity.publicKey,
		signedPreKey: { keyId: signed.keyId, publicKey: signed.keyPair.publicKey, signature: signed.signature },
		oneTimePreKey: { keyId: first.keyId, publicKey: first.keyPair.publicKey }
	}
}

const pairUp = async (a, b) => {
	await b.processPeerBundle(PEER_A, await bundleFor(a))
	await a.processPeerBundle(PEER_B, await bundleFor(b))
}

const buildPruned = async () => {
	const storeA = new InMemorySignalStore()
	const a = new EngineSignalProvider(storeA, { operationTimeoutMs: 30000 })
	const b = new EngineSignalProvider(new InMemorySignalStore(), { operationTimeoutMs: 30000 })
	await pairUp(a, b)
	const bodies = []
	for (let i = 0; i < 4000; i += 1) {
		bodies.push(await b.encryptForPeer(PEER_A, enc(`m${i}`)))
	}

	await a.decryptFromPeer(PEER_B, bodies[0].kind, bodies[0].body)
	await a.decryptFromPeer(PEER_B, bodies[1999].kind, bodies[1999].body)
	await a.decryptFromPeer(PEER_B, bodies[3999].kind, bodies[3999].body)
	const tombs = await storeA.loadSessionPruneTombstones('628222.0')
	return { storeA, bodies, tombCount: Array.isArray(tombs) ? tombs.length : -1 }
}

const runCase = async (faultLoad) => {
	const { storeA, bodies, tombCount } = await buildPruned()
	if (faultLoad) {
		storeA.loadSessionPruneTombstones = async () => {
			throw new Error('disk down')
		}
	}

	const seamErrors = []
	const a2 = new EngineSignalProvider(storeA, {
		operationTimeoutMs: 30000,
		onStoreFailure: (err) => {
			seamErrors.push(err)
		}
	})
	const verdict = await settle(a2.decryptFromPeer(PEER_B, bodies[1].kind, bodies[1].body))
	return { tombCount, code: verdict.ok ? 'ok' : verdict.code, seamErrors }
}

test('fix1720 control: a loaded tombstone classifies the pruned message corrupt-skipped-key', async () => {
	const control = await runCase(false)
	assert.equal(control.tombCount, 1)
	assert.equal(control.code, 'signal/corrupt-skipped-key')
	assert.equal(control.seamErrors.length, 0)
})

test('fix1720: a failing tombstone load seams store-failed instead of degrading silently', async () => {
	const treatment = await runCase(true)
	assert.equal(treatment.tombCount, 1)
	assert.equal(treatment.code, 'signal/replayed-message', 'classification still answers from the in-memory map')
	assert.ok(treatment.seamErrors.length > 0, 'the load failure must reach the host seam')
	assert.equal(treatment.seamErrors[0].code, 'signal/store-failed')
	assert.equal(treatment.seamErrors[0].context?.address, '628222.0')
})
