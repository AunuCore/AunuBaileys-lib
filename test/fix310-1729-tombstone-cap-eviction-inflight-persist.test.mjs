// fix310-1729-tombstone-cap-eviction-inflight-persist.test.mjs —
// HB-627 addendum 35 (batch 3.1.0 item 60): the tombstone
// map cap eviction in tombstoneMapFor dropped the oldest
// address's map (and its hydration mark) with no persist
// first and no seam. When that address's persist was still
// waiting on its hydration load, the write woke to a missing
// map and returned silently — the just-noted prune
// tombstones vanished from memory and never landed durable.
// Eviction now skips addresses with an in-flight persist,
// and a write that still finds its map gone seams.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const enc = (s) => new TextEncoder().encode(s)
const PEER_B = '628222'
const PEER_A = '628111'
const VICTIM = '628222.0'

const settle = async (promise) => {
	try {
		return { ok: true, value: await promise }
	} catch (err) {
		return { ok: false, code: err && typeof err.code === 'string' ? err.code : 'NONE' }
	}
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

class GatedTombstoneStore extends InMemorySignalStore {
	constructor() {
		super()
		this.gateAddress = undefined
		this.gateHeld = false
		this.releaseGate = null
		this.saves = []
	}
	async loadSessionPruneTombstones(address) {
		if (address === this.gateAddress && !this.gateHeld) {
			this.gateHeld = true
			await new Promise((resolve) => {
				this.releaseGate = resolve
			})
		}
		return super.loadSessionPruneTombstones(address)
	}
	async saveSessionPruneTombstones(address, tombstones) {
		this.saves.push({ address, count: tombstones.length })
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

const runCase = async (fillerCount) => {
	const store = new GatedTombstoneStore()
	let seamCalls = 0
	const options = {
		operationTimeoutMs: 60000,
		onStoreFailure: () => {
			seamCalls += 1
		}
	}
	const a = new EngineSignalProvider(store, options)
	const b0 = new EngineSignalProvider(new InMemorySignalStore(), { operationTimeoutMs: 60000 })
	const pair = await b0.identityKeyPair()
	const bIdentity = {
		identity: { publicKey: pair.publicKey, privateKey: pair.privateKey },
		registrationId: await b0.registrationId()
	}
	let delayed
	const reinstall = async (index) => {
		const b = new EngineSignalProvider(new InMemorySignalStore(), { operationTimeoutMs: 60000 })
		await b.reseedIdentity(bIdentity)
		await b.processPeerBundle(PEER_A, await bundleFor(a, 500 + index * 10))
		const t0 = await b.encryptForPeer(PEER_A, enc(`s${index}-t0`))
		await a.decryptFromPeer(PEER_B, t0.kind, t0.body)
		const r0 = await a.encryptForPeer(PEER_B, enc(`s${index}-r0`))
		await b.decryptFromPeer(PEER_A, r0.kind, r0.body)
		const t1 = await b.encryptForPeer(PEER_A, enc(`s${index}-t1`))
		await a.decryptFromPeer(PEER_B, t1.kind, t1.body)
		if (index === 2) {
			delayed = await b.encryptForPeer(PEER_A, enc('s2-delayed'))
		}
		const r1 = await a.encryptForPeer(PEER_B, enc(`s${index}-r1`))
		await b.decryptFromPeer(PEER_A, r1.kind, r1.body)
		return b
	}
	for (let i = 1; i <= 41; i += 1) {
		await reinstall(i)
	}
	await sleep(200)
	const durableBefore = await store.loadSessionPruneTombstones(VICTIM)
	// Life 2: the bundle archives entry 41 and the encrypt's
	// save drops entry 2 — its tombstone persist starts by
	// hydrating, and that load is gated.
	const a2 = new EngineSignalProvider(store, options)
	const b42 = new EngineSignalProvider(new InMemorySignalStore(), { operationTimeoutMs: 60000 })
	await b42.reseedIdentity(bIdentity)
	store.gateAddress = VICTIM
	const savesBefore = store.saves.length
	await a2.processPeerBundle(PEER_B, await bundleFor(b42, 990))
	await a2.encryptForPeer(PEER_B, enc('life2'))
	for (let waited = 0; waited < 5000 && !store.gateHeld; waited += 10) {
		await sleep(10)
	}
	assert.equal(store.gateHeld, true, 'the persist hydration load is in flight')
	for (let base = 0; base < fillerCount; base += 250) {
		const batch = []
		for (let i = base; i < Math.min(base + 250, fillerCount); i += 1) {
			batch.push(a2.resetPeer(`6289${String(100000 + i)}`))
		}
		await Promise.all(batch)
	}
	store.gateAddress = undefined
	store.releaseGate()
	for (
		let waited = 0;
		waited < 10000 && !store.saves.slice(savesBefore).some((save) => save.address === VICTIM);
		waited += 50
	) {
		await sleep(50)
	}
	await sleep(200)
	const durableAfter = await store.loadSessionPruneTombstones(VICTIM)
	const verdict = await settle(a2.decryptFromPeer(PEER_B, delayed.kind, delayed.body))
	return {
		durableBefore: durableBefore?.length ?? 0,
		durableAfter: durableAfter?.length ?? 0,
		verdict: verdict.ok ? 'ok' : verdict.code,
		seam: seamCalls
	}
}

test('control: without cap pressure the in-flight persist lands', async () => {
	const control = await runCase(10)
	assert.ok(control.durableAfter > control.durableBefore, 'entry 2 tombstones persisted')
	assert.equal(control.verdict, 'signal/corrupt-skipped-key')
})

test('cap eviction does not discard a map whose persist is in flight', async () => {
	const treatment = await runCase(1000)
	assert.ok(
		treatment.durableAfter > treatment.durableBefore,
		`entry 2 tombstones persisted under cap pressure (before=${treatment.durableBefore} after=${treatment.durableAfter})`
	)
	assert.equal(treatment.verdict, 'signal/corrupt-skipped-key')
})
