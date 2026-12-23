// fix310-1726-evicted-entry-tombstone-prior-load-retry.test.mjs —
// HB-1025 addendum 4 (batch 3.1.0 item 57): whole-chain
// tombstone derivation for engine-evicted entries depended
// on one prior-record load in storeSession. A transient
// failure of that load derived nothing silently (no retry,
// no seam), and the save then overwrote the prior record so
// the derivation could never repeat — the evicted entry's
// tombstones were lost permanently. The prior load now
// retries once and seams a still-failing load, like
// snapshotSession.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const enc = (s) => new TextEncoder().encode(s)
const PEER_B = '628222'
const PEER_A = '628111'

const settle = async (promise) => {
	try {
		return { ok: true, value: await promise }
	} catch (err) {
		return { ok: false, code: err && typeof err.code === 'string' ? err.code : 'NONE' }
	}
}

class CountingStore extends InMemorySignalStore {
	constructor() {
		super()
		this.counting = false
		this.loadCount = 0
		this.throwAt = -1
		this.durable = new Map()
	}
	async loadSession(address) {
		if (this.counting) {
			this.loadCount += 1
			if (this.loadCount === this.throwAt) throw new Error('disk down')
		}
		return super.loadSession(address)
	}
	async saveSessionPruneTombstones(address, tombstones) {
		this.durable.set(address, tombstones)
		return super.saveSessionPruneTombstones(address, tombstones)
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

// S2 holds a skipped slot for u1; cycle 42's archive evicts
// S2 inside the engine during the trigger decrypt.
const buildCycles = async (store, seamCounter) => {
	const a = new EngineSignalProvider(store, {
		operationTimeoutMs: 60000,
		onStoreFailure: () => {
			seamCounter.n += 1
		}
	})
	const b1 = new EngineSignalProvider(new InMemorySignalStore(), { operationTimeoutMs: 60000 })
	await pairUp(a, b1)
	const t0 = await b1.encryptForPeer(PEER_A, enc('s1-t0'))
	await a.decryptFromPeer(PEER_B, t0.kind, t0.body)
	const pair = await b1.identityKeyPair()
	const registrationId = await b1.registrationId()
	const bIdentity = { identity: { publicKey: pair.publicKey, privateKey: pair.privateKey }, registrationId }
	const reinstallProvider = async (preKeyStart) => {
		const b = new EngineSignalProvider(new InMemorySignalStore(), { operationTimeoutMs: 60000 })
		await b.reseedIdentity(bIdentity)
		await b.processPeerBundle(PEER_A, await bundleFor(a, preKeyStart))
		return b
	}
	const b2 = await reinstallProvider(20)
	const s2t0 = await b2.encryptForPeer(PEER_A, enc('s2-t0'))
	await a.decryptFromPeer(PEER_B, s2t0.kind, s2t0.body)
	const s2r0 = await a.encryptForPeer(PEER_B, enc('s2-r0'))
	await b2.decryptFromPeer(PEER_A, s2r0.kind, s2r0.body)
	const u0 = await b2.encryptForPeer(PEER_A, enc('s2-u0'))
	const u1 = await b2.encryptForPeer(PEER_A, enc('s2-u1'))
	const u2 = await b2.encryptForPeer(PEER_A, enc('s2-u2'))
	await a.decryptFromPeer(PEER_B, u0.kind, u0.body)
	await a.decryptFromPeer(PEER_B, u2.kind, u2.body)
	const reinstall = async (preKeyStart, tag) => {
		const b = await reinstallProvider(preKeyStart)
		return b.encryptForPeer(PEER_A, enc(`${tag}-t0`))
	}
	for (let cycle = 3; cycle <= 41; cycle += 1) {
		const m = await reinstall(10 + cycle * 10, `s${cycle}`)
		await a.decryptFromPeer(PEER_B, m.kind, m.body)
	}
	const trigger = await reinstall(500, 's42')
	return { a, trigger, late: u1 }
}

const wholeChainCount = (store) => {
	let n = 0
	for (const list of store.durable.values()) {
		if (Array.isArray(list)) {
			for (const t of list) {
				if (t.wholeChain) n += 1
			}
		}
	}
	return n
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test('no single load failure during the evicting decrypt silently loses the evicted entry tombstones', async () => {
	// Control: count the loads of the evicting decrypt and
	// the whole-chain tombstones it lands.
	const controlSeam = { n: 0 }
	const controlStore = new CountingStore()
	const controlBuilt = await buildCycles(controlStore, controlSeam)
	controlStore.counting = true
	controlStore.loadCount = 0
	const controlDecrypt = await settle(
		controlBuilt.a.decryptFromPeer(PEER_B, controlBuilt.trigger.kind, controlBuilt.trigger.body)
	)
	controlStore.counting = false
	assert.equal(controlDecrypt.ok, true)
	const totalLoads = controlStore.loadCount
	await sleep(30)
	const controlWhole = wholeChainCount(controlStore)
	assert.ok(controlWhole > 0, 'the control lands whole-chain tombstones')
	const controlA2 = new EngineSignalProvider(controlStore, { operationTimeoutMs: 60000 })
	const controlLate = await settle(controlA2.decryptFromPeer(PEER_B, controlBuilt.late.kind, controlBuilt.late.body))
	assert.equal(controlLate.code, 'signal/corrupt-skipped-key')

	// Treatment: throw once on the k-th load. Whatever load
	// fails, the outcome must never be the silent loss:
	// decrypt ok + seam 0 + fewer tombstones + a late
	// message that no longer classifies corrupt-skipped-key.
	for (let k = totalLoads; k >= 1; k -= 1) {
		const seam = { n: 0 }
		const store = new CountingStore()
		const built = await buildCycles(store, seam)
		store.counting = true
		store.loadCount = 0
		store.throwAt = k
		const d = await settle(built.a.decryptFromPeer(PEER_B, built.trigger.kind, built.trigger.body))
		store.counting = false
		store.throwAt = -1
		await sleep(30)
		const whole = wholeChainCount(store)
		if (d.ok && seam.n === 0) {
			assert.equal(whole, controlWhole, `load ${k}: tombstones landed despite the flake`)
			const a2 = new EngineSignalProvider(store, { operationTimeoutMs: 60000 })
			const late = await settle(a2.decryptFromPeer(PEER_B, built.late.kind, built.late.body))
			assert.equal(late.code, 'signal/corrupt-skipped-key', `load ${k}: the late message keeps its verdict`)
		}
	}
})
