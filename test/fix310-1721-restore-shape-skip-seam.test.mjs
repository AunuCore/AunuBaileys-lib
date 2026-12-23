// fix1721 (HB-712 addendum 6): restoreNonWinningSessions skipped the
// restore silently when a parsed record was not a record or held no
// _sessions map — the only two skips in the function without the
// noteRestoreFailure seam its cap/duplicate/parse facets take. The
// collateral ratchet damage stayed in the live session and its next
// genuine message died, with no trace. Both shape returns now seam.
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

class FlipStore extends InMemorySignalStore {
	constructor() {
		super()
		this.armed = false
		this.savedSinceArm = false
		this.flips = 0
	}

	async saveSession(id, serialized) {
		if (this.armed) this.savedSinceArm = true
		return super.saveSession(id, serialized)
	}

	async loadSession(id) {
		if (this.armed && this.savedSinceArm && this.flips === 0) {
			this.flips += 1
			return '[]'
		}

		return super.loadSession(id)
	}
}

const runCase = async (flip) => {
	const storeA = new FlipStore()
	const seamErrors = []
	const a = new EngineSignalProvider(storeA, {
		operationTimeoutMs: 30000,
		onStoreFailure: (err) => {
			seamErrors.push(err)
		}
	})
	const b1 = new EngineSignalProvider(new InMemorySignalStore(), { operationTimeoutMs: 30000 })
	await pairUp(a, b1)
	const s0 = await b1.encryptForPeer(PEER_A, enc('s0'))
	await a.decryptFromPeer(PEER_B, s0.kind, s0.body)
	const r0 = await a.encryptForPeer(PEER_B, enc('r0'))
	await b1.decryptFromPeer(PEER_A, r0.kind, r0.body)
	const s1 = await b1.encryptForPeer(PEER_A, enc('s1-stale'))
	const pair = await b1.identityKeyPair()
	const registrationId = await b1.registrationId()
	const b2 = new EngineSignalProvider(new InMemorySignalStore(), { operationTimeoutMs: 30000 })
	await b2.reseedIdentity({
		identity: { publicKey: pair.publicKey, privateKey: pair.privateKey },
		registrationId
	})
	await b2.processPeerBundle(PEER_A, await bundleFor(a, 10))
	const t0 = await b2.encryptForPeer(PEER_A, enc('t0'))
	await a.decryptFromPeer(PEER_B, t0.kind, t0.body)
	const r1 = await a.encryptForPeer(PEER_B, enc('r1'))
	await b2.decryptFromPeer(PEER_A, r1.kind, r1.body)
	const t1 = await b2.encryptForPeer(PEER_A, enc('t1-genuine'))
	storeA.armed = flip
	const seamBefore = seamErrors.length
	const stale = await settle(a.decryptFromPeer(PEER_B, s1.kind, s1.body))
	const seamDuringStale = seamErrors.slice(seamBefore)
	storeA.armed = false
	const genuine = await settle(a.decryptFromPeer(PEER_B, t1.kind, t1.body))
	return {
		staleOk: stale.ok,
		seamDuringStale,
		flips: storeA.flips,
		genuineCode: genuine.ok ? 'ok' : genuine.code
	}
}

test('fix1721 control: a whole restore repairs the collateral step, no seam', async () => {
	const control = await runCase(false)
	assert.equal(control.staleOk, true)
	assert.equal(control.seamDuringStale.length, 0)
	assert.equal(control.genuineCode, 'ok')
})

test('fix1721: a shape-invalid restore record seams instead of skipping silently', async () => {
	const treatment = await runCase(true)
	assert.equal(treatment.staleOk, true, 'the winning plaintext still returns')
	assert.equal(treatment.flips, 1)
	assert.ok(treatment.seamDuringStale.length > 0, 'the skipped restore must reach the host seam')
	assert.equal(treatment.seamDuringStale[0].code, 'signal/store-failed')
	assert.equal(treatment.genuineCode, 'signal/invalid-ciphertext', 'the damage stands, now observably')
})
