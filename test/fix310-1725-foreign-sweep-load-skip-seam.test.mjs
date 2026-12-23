// fix1725 (HB-976 addendum 6): the foreign-identity sweep's per-id
// load failures (other than the corrupt refusal it re-mints) were
// silent best-effort skips — the skipped id kept its foreign
// signature, wedged behind the never-re-mint rule, and the bootstrap
// resolved success with no seam call. The skip now seams
// noteStoreFailure; the sweep stays best-effort.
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

class SpkLoadFaultStore extends InMemorySignalStore {
	constructor() {
		super()
		this.failLoadId = -1
		this.hideIdentity = false
	}

	async loadIdentity() {
		if (this.hideIdentity) return undefined
		return super.loadIdentity()
	}

	async saveIdentity(identity) {
		this.hideIdentity = false
		return super.saveIdentity(identity)
	}

	async loadSignedPreKey(keyId) {
		if (keyId === this.failLoadId) throw new Error('disk down')
		return super.loadSignedPreKey(keyId)
	}
}

const runCase = async (faultId) => {
	const store = new SpkLoadFaultStore()
	const p1 = new EngineSignalProvider(store, { operationTimeoutMs: 5000 })
	await p1.identityKeyPair()
	await p1.generateSignedPreKey(2)
	await p1.generateSignedPreKey(3)
	store.hideIdentity = true
	store.failLoadId = faultId
	const seamErrors = []
	const p2 = new EngineSignalProvider(store, {
		operationTimeoutMs: 5000,
		onStoreFailure: (err) => {
			seamErrors.push(err)
		}
	})
	const boot = await settle(p2.identityKeyPair())
	const seamDuringBoot = [...seamErrors]
	store.failLoadId = -1
	const gen2 = await settle(p2.generateSignedPreKey(2))
	const bundle = await settle(p2.ownPreKeyBundle({ oneTimeCount: 1 }))
	return {
		bootOk: boot.ok,
		seamDuringBoot,
		gen2Code: gen2.ok ? 'ok' : gen2.code,
		bundleOk: bundle.ok,
		bundleKeyId: bundle.ok ? bundle.value.signedPreKey.keyId : -1
	}
}

test('fix1725 control: a clean sweep re-mints every foreign id, no seam', async () => {
	const control = await runCase(-1)
	assert.equal(control.bootOk, true)
	assert.equal(control.seamDuringBoot.length, 0)
	assert.equal(control.gen2Code, 'ok')
	assert.equal(control.bundleOk, true)
	assert.equal(control.bundleKeyId, 3)
})

test('fix1725: a per-id load failure in the sweep seams store-failed with the keyId', async () => {
	const treatment = await runCase(2)
	assert.equal(treatment.bootOk, true, 'the sweep stays best-effort: bootstrap succeeds')
	assert.ok(treatment.seamDuringBoot.length > 0, 'the skipped id must reach the host seam')
	assert.equal(treatment.seamDuringBoot[0].code, 'signal/store-failed')
	assert.equal(treatment.seamDuringBoot[0].context?.keyId, 2)
	assert.equal(treatment.gen2Code, 'signal/corrupt-signed-pre-key', 'the id stays wedged, now observably')
	assert.equal(treatment.bundleOk, true)
	assert.equal(treatment.bundleKeyId, 3)
})
