// fix1718 (HB-976 addendum 5): reseed signed-pre-key heal failures
// were swallowed whole — a failed re-mint left its id signed by the
// replaced identity and wedged behind the never-re-mint rule, the
// reseed resolved success, and the host seam saw nothing. Per-id
// failures in invalidateSupersededSignedPreKeys and heal failures in
// queueSignedPreKeyHeal now seam noteStoreFailure.
import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const codeOf = (err) => (err && typeof err.code === 'string' ? err.code : `NONE:${err?.constructor?.name ?? typeof err}`)
const settle = async (promise) => {
	try {
		return { ok: true, value: await promise }
	} catch (err) {
		return { ok: false, code: codeOf(err) }
	}
}

class SpkFaultStore extends InMemorySignalStore {
	constructor() {
		super()
		this.failSpkId = -1
	}

	async saveSignedPreKey(record) {
		if (record.keyId === this.failSpkId) throw new Error('disk down')
		return super.saveSignedPreKey(record)
	}
}

const identityBOf = async () => {
	const throwaway = new EngineSignalProvider(new InMemorySignalStore(), { operationTimeoutMs: 5000 })
	const pair = await throwaway.identityKeyPair()
	const registrationId = await throwaway.registrationId()
	return { identity: { publicKey: pair.publicKey, privateKey: pair.privateKey }, registrationId }
}

const runCase = async (faultId) => {
	const store = new SpkFaultStore()
	const seamErrors = []
	const provider = new EngineSignalProvider(store, {
		operationTimeoutMs: 5000,
		onStoreFailure: (err) => {
			seamErrors.push(err)
		}
	})
	await provider.identityKeyPair()
	await provider.generateSignedPreKey(2)
	await provider.generateSignedPreKey(3)
	const seedB = await identityBOf()
	store.failSpkId = faultId
	const seamBefore = seamErrors.length
	const reseed = await settle(provider.reseedIdentity(seedB))
	const seamDuringReseed = seamErrors.slice(seamBefore)
	store.failSpkId = -1
	const gen2 = await settle(provider.generateSignedPreKey(2))
	const bundle = await settle(provider.ownPreKeyBundle({ oneTimeCount: 1 }))
	return {
		reseedOk: reseed.ok,
		seamDuringReseed,
		gen2Code: gen2.ok ? 'ok' : gen2.code,
		bundleOk: bundle.ok,
		bundleKeyId: bundle.ok ? bundle.value.signedPreKey.keyId : -1
	}
}

test('fix1718 control: a clean reseed re-mints every id with no seam call', async () => {
	const control = await runCase(-1)
	assert.equal(control.reseedOk, true)
	assert.equal(control.seamDuringReseed.length, 0)
	assert.equal(control.gen2Code, 'ok')
	assert.equal(control.bundleOk, true)
	assert.equal(control.bundleKeyId, 4)
})

test('fix1718: a failed per-id re-mint seams store-failed with the keyId; the reseed still succeeds', async () => {
	const treatment = await runCase(2)
	assert.equal(treatment.reseedOk, true, 'best-effort is preserved: the reseed does not fail')
	assert.ok(treatment.seamDuringReseed.length > 0, 'the wedged id must reach the host seam')
	const seam = treatment.seamDuringReseed[0]
	assert.equal(seam.code, 'signal/store-failed')
	assert.equal(seam.context?.keyId, 2)
	assert.equal(treatment.gen2Code, 'signal/corrupt-signed-pre-key', 'the id stays wedged, now observably')
	assert.equal(treatment.bundleOk, true)
	assert.equal(treatment.bundleKeyId, 4)
})
