// fix307-b-spk-retired.test.mjs — Batch B regression tests:
// signed pre-key consistency and the group retired sender-key id
// list (src/signal/engine-provider.ts).
//
// HB-577 add. 2: generateSignedPreKey handed back a stored signed
//   pre-key whose signature does not verify against the current
//   identity, while ownPreKeyBundle refused the very same record —
//   both consumers of the record now apply the consistency check.
// HB-695 add. 3: the retired sender-key id list was capped at 8 in
//   memory AND in the persisted slot, so the ninth rotation forgot
//   the oldest retired id permanently and a delayed backlog
//   distribution rolled the receiver back onto the abandoned
//   chain (and retired the live id in its place). The cap is now
//   64 per state key.
// HB-695 add. 4: the hydration memo marked a state key hydrated
//   BEFORE the durable retired list was loaded, so one transient
//   load failure blinded the retirement guard for the provider's
//   whole lifetime. The memo is now written only after a
//   successful load, so the next call retries the hydration.
//
// Harness follows the fix303-signal style: real providers over
// in-memory stores. Deterministic + offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const enc = new TextEncoder()
const dec = new TextDecoder()

const GROUP = 'g1'
const SENDER = 'alice'
const STATE_KEY = `peer:${GROUP}:${SENDER}.0`

const hasCode = (code) => (err) => err instanceof Error && err.code === code

test('HB-577 add. 2: generateSignedPreKey refuses a stored signed pre-key signed by a different identity', async () => {
	// Provider A mints a signed pre-key under A's identity.
	const a = new EngineSignalProvider(new InMemorySignalStore())
	await a.identityKeyPair()
	const foreign = await a.generateSignedPreKey(1)
	// Provider B has its own identity, but its store is handed A's
	// record — the two halves of a bootstrap that landed from
	// different attempts.
	const storeB = new InMemorySignalStore()
	// HB-625 addendum 19: the save boundary now refuses a
	// foreign-signed record outright, so the mismatched record
	// is injected at load — the shape a torn bootstrap leaves.
	const foreignRecord = {
		keyId: foreign.keyId,
		keyPair: { publicKey: foreign.keyPair.publicKey, privateKey: foreign.keyPair.privateKey },
		signature: foreign.signature
	}
	const wrappedB = Object.create(storeB)
	// HB-976 heals a divergent store at bootstrap, so the
	// foreign record lands after boot: both consumers then
	// meet it as the stored current record and must refuse.
	let injectForeign = false
	wrappedB.loadSignedPreKey = async (keyId) =>
		injectForeign && (keyId === undefined || keyId === foreignRecord.keyId) ? foreignRecord : storeB.loadSignedPreKey(keyId)
	const b = new EngineSignalProvider(wrappedB)
	await b.identityKeyPair()
	injectForeign = true
	// Both consumers of the record now refuse it with the same
	// diagnosis; before the fix generateSignedPreKey returned it
	// as if it were B's own.
	await assert.rejects(b.generateSignedPreKey(1), hasCode('signal/corrupt-signed-pre-key'))
	await assert.rejects(b.ownPreKeyBundle({ oneTimeCount: 0 }), hasCode('signal/corrupt-signed-pre-key'))
})

test('HB-577 add. 2: a stored signed pre-key signed by the current identity is still returned', async () => {
	const c = new EngineSignalProvider(new InMemorySignalStore())
	await c.identityKeyPair()
	const minted = await c.generateSignedPreKey(1)
	// The idempotent re-read path: the stored record verifies
	// against the identity that signed it, so it comes back.
	const again = await c.generateSignedPreKey(1)
	assert.equal(again.keyId, minted.keyId)
	assert.deepEqual(Buffer.from(again.keyPair.publicKey), Buffer.from(minted.keyPair.publicKey))
	const bundle = await c.ownPreKeyBundle({ oneTimeCount: 0 })
	assert.equal(bundle.signedPreKey.keyId, minted.keyId)
})

/** Ten independent senders (ten reinstalls) with ten distinct chains for one group. */
const tenRotations = async () => {
	const senders = []
	const distributions = []
	for (let i = 0; i < 10; i += 1) {
		const sender = new EngineSignalProvider(new InMemorySignalStore())
		const { distributionMessage } = await sender.createGroupSession(GROUP)
		senders.push(sender)
		distributions.push(distributionMessage)
	}
	const keyIds = distributions.map((d) => JSON.parse(dec.decode(d)).keyId)
	assert.equal(new Set(keyIds).size, 10)
	return { senders, distributions, keyIds }
}

test('HB-695 add. 3: the oldest retired id is still refused after ten rotations', async () => {
	const store = new InMemorySignalStore()
	const receiver = new EngineSignalProvider(store)
	const { senders, distributions, keyIds } = await tenRotations()
	for (const distribution of distributions) {
		await receiver.processGroupDistribution(GROUP, SENDER, distribution)
	}
	// The persisted list carries every retired id, the oldest
	// included — the old cap of 8 dropped it from both tiers.
	// HB-695 add. 8 (batch 3.0.23): the most recent retired id
	// rides the fallback slot instead of the list, so nine
	// retirements persist eight list entries plus the fallback.
	const persisted = await store.loadRetiredSenderKeyIds(STATE_KEY)
	assert.equal(persisted?.length, 8)
	assert.ok(persisted?.includes(keyIds[0]))
	// A delayed backlog copy of the first distribution is refused
	// as stale; before the fix it was accepted as a rotation and
	// rolled the receiver back onto the abandoned chain.
	await assert.rejects(
		receiver.processGroupDistribution(GROUP, SENDER, distributions[0]),
		hasCode('signal/distribution-stale')
	)
	// The live chain is untouched: its distribution redelivery is
	// accepted and its messages still decrypt.
	await receiver.processGroupDistribution(GROUP, SENDER, distributions[9])
	const live = await senders[9].encryptForGroup(GROUP, enc.encode('live-k10'))
	assert.equal(dec.decode(await receiver.decryptFromGroup(GROUP, SENDER, live)), 'live-k10')
	// A fresh provider over the same store hydrates the full list
	// and refuses the stale distribution too.
	const restarted = new EngineSignalProvider(store)
	await assert.rejects(
		restarted.processGroupDistribution(GROUP, SENDER, distributions[0]),
		hasCode('signal/distribution-stale')
	)
})

/** A store whose retired-list load throws a set number of times before delegating. */
class FlakyRetiredStore extends InMemorySignalStore {
	constructor() {
		super()
		this.retiredLoadThrowsLeft = 0
	}

	async loadRetiredSenderKeyIds(stateKey) {
		if (this.retiredLoadThrowsLeft > 0) {
			this.retiredLoadThrowsLeft -= 1
			throw new Error('simulated transient failure on loadRetiredSenderKeyIds')
		}
		return super.loadRetiredSenderKeyIds(stateKey)
	}
}

/** Re-encode a distribution message under a different key id (a rotation of the same chain). */
const reencodeDistribution = (distribution, keyId) => {
	const parsed = JSON.parse(dec.decode(distribution))
	parsed.keyId = keyId
	parsed.iteration = 0
	return enc.encode(JSON.stringify(parsed))
}

test('HB-695 add. 4: one transient retired-list load failure does not poison the hydration memo', async () => {
	const sender = new EngineSignalProvider(new InMemorySignalStore())
	const store = new FlakyRetiredStore()
	// Life 1: the receiver rotates k1 -> k2; the durable slot now
	// holds [k1] and the live state is k2.
	const life1 = new EngineSignalProvider(store)
	const dist = await sender.createGroupSession(GROUP)
	const k1 = dist.keyId
	const k2 = (k1 + 1) >>> 0
	await life1.processGroupDistribution(GROUP, SENDER, dist.distributionMessage)
	await life1.processGroupDistribution(GROUP, SENDER, reencodeDistribution(dist.distributionMessage, k2))
	// HB-695 add. 8: k1 rides the fallback slot after one
	// rotation; the retired list is still empty.
	assert.equal(await store.loadRetiredSenderKeyIds(STATE_KEY), undefined)
	assert.equal((await store.loadSenderKeyState(`peer-previous:${GROUP}:${SENDER}.0`))?.keyId, k1)
	// Life 2: a fresh provider whose first hydration load throws
	// once. The failure itself surfaces as a store failure and the
	// live state is untouched.
	const life2 = new EngineSignalProvider(store)
	store.retiredLoadThrowsLeft = 1
	await assert.rejects(
		life2.processGroupDistribution(GROUP, SENDER, dist.distributionMessage),
		hasCode('signal/store-failed')
	)
	const state = await store.loadSenderKeyState(STATE_KEY)
	assert.equal(state?.keyId, k2)
	// The retry hydrates for real this time. Before the fix the
	// poisoned memo skipped the load, the guard consulted an
	// empty list, and the retry ACCEPTED k1 as a rotation —
	// retiring the live k2 permanently. HB-695 add. 8: k1 is
	// the fallback chain, so its redistribution promotes it
	// back and demotes k2 to the fallback slot — nothing is
	// retired, and k2's next redistribution swaps back.
	await life2.processGroupDistribution(GROUP, SENDER, dist.distributionMessage)
	const stateAfter = await store.loadSenderKeyState(STATE_KEY)
	assert.equal(stateAfter?.keyId, k1)
	assert.equal((await store.loadSenderKeyState(`peer-previous:${GROUP}:${SENDER}.0`))?.keyId, k2)
	assert.equal(await store.loadRetiredSenderKeyIds(STATE_KEY), undefined)
})
