// fix310-1728-group-fallback-consistency-full-gap-proof.test.mjs —
// HB-1048 addendum 13 (batch 3.1.0 item 59): the group
// decrypt fallback gate judged same-chain with
// senderKeyChainsConsistent, whose proof stops at
// MAX_CHAIN_JUMP + 1 steps. A true duplicate copy lagging
// further read as "not a copy", so the current slot's
// replayed-message verdict tried the fallback — which still
// held the pre-consumption position, decrypted the consumed
// iteration again, and promotion swapped the slots. The
// gate now uses the full-gap proof synchroniseSenderKeyCopy
// already runs (walk to the resync budget).

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore, parsePeerId } from '../dist/esm/signal/index.js'

const enc = (s) => new TextEncoder().encode(s)
const dec = (b) => new TextDecoder().decode(b)
const GROUP = '120363@g.us'
const SENDER = '628111'
const TOTAL = 1502
const REPLAY_AT = 5

const settle = async (promise) => {
	try {
		return { ok: true, value: await promise }
	} catch (err) {
		return { ok: false, code: err && typeof err.code === 'string' ? err.code : 'NONE' }
	}
}

const buildSnapshots = async () => {
	const sender = new EngineSignalProvider(new InMemorySignalStore(), { operationTimeoutMs: 60000 })
	const created = await sender.createGroupSession(GROUP)
	const dist = JSON.parse(dec(created.distributionMessage))
	const recvStore = new InMemorySignalStore()
	const receiver = new EngineSignalProvider(recvStore, { operationTimeoutMs: 60000 })
	await receiver.processGroupDistribution(GROUP, SENDER, created.distributionMessage)
	const keys = await recvStore.senderKeyStateKeys()
	const peerKey = keys.find((k) => k.startsWith('peer:'))
	const previousKey = peerKey.replace('peer:', 'peer-previous:')
	let replayEnvelope
	const snapshots = {}
	for (let i = 0; i < TOTAL; i += 1) {
		const body = await sender.encryptForGroup(GROUP, enc(`m-${i}`))
		if (i === REPLAY_AT) replayEnvelope = body
		assert.equal(dec(await receiver.decryptFromGroup(GROUP, SENDER, body)), `m-${i}`)
		const done = i + 1
		if (done === 501 || done === TOTAL) {
			snapshots[done] = await recvStore.loadSenderKeyState(peerKey)
		}
	}
	const stateAtZero = {
		keyId: dist.keyId,
		iteration: 0,
		chainKey: new Uint8Array(Buffer.from(dist.chainKey, 'base64')),
		signingPublicKey: new Uint8Array(Buffer.from(dist.signingPublicKey, 'base64')),
		skippedMessageKeys: []
	}
	return { peerKey, previousKey, snapshots, stateAtZero, replayEnvelope, sender, created }
}

const runCase = async (built, fallbackState) => {
	const store = new InMemorySignalStore()
	await store.saveSenderKeyState(built.peerKey, built.snapshots[TOTAL])
	if (fallbackState !== undefined) {
		await store.saveSenderKeyState(built.previousKey, fallbackState)
	}
	const p = new EngineSignalProvider(store, { operationTimeoutMs: 60000 })
	const r = await settle(p.decryptFromGroup(GROUP, SENDER, built.replayEnvelope))
	const currentAfter = await store.loadSenderKeyState(built.peerKey)
	return { verdict: r.ok ? `ok:${dec(r.value)}` : r.code, currentIterationAfter: currentAfter?.iteration }
}

test('a true copy lagging past the old bound still reads as a copy: the replay verdict stands', async () => {
	const built = await buildSnapshots()
	const noFallback = await runCase(built, undefined)
	assert.equal(noFallback.verdict, 'signal/replayed-message')
	assert.equal(noFallback.currentIterationAfter, TOTAL)

	const withinBound = await runCase(built, built.snapshots[501])
	assert.equal(withinBound.verdict, 'signal/replayed-message', 'gap 1001 control')
	assert.equal(withinBound.currentIterationAfter, TOTAL)

	const treatment = await runCase(built, built.stateAtZero)
	assert.equal(treatment.verdict, 'signal/replayed-message', 'gap 1502: the full-gap proof holds the gate')
	assert.equal(treatment.currentIterationAfter, TOTAL, 'no promotion swaps the current slot backward')
})

test('an abandoned proof walk fails the decrypt as abandoned instead of running as a zombie', async () => {
	const built = await buildSnapshots()
	const store = new InMemorySignalStore()
	await store.saveSenderKeyState(built.peerKey, built.snapshots[TOTAL])
	await store.saveSenderKeyState(built.previousKey, built.snapshots[501])
	// A 1 ms operation budget abandons the proof walk at its
	// first yield checkpoint; the decrypt must surface the
	// abandonment (lock-timeout), not complete the walk and
	// not promote the fallback on the dead caller's behalf.
	// The fallback load is slowed past the budget so the
	// abandonment lands before the proof on any box speed.
	const rawLoad = store.loadSenderKeyState.bind(store)
	store.loadSenderKeyState = async (key) => {
		if (key === built.previousKey) {
			await new Promise((resolve) => setTimeout(resolve, 50))
		}

		return rawLoad(key)
	}
	const p = new EngineSignalProvider(store, { operationTimeoutMs: 1 })
	const r = await settle(p.decryptFromGroup(GROUP, SENDER, built.replayEnvelope))
	assert.equal(r.ok, false)
	assert.equal(r.code, 'signal/lock-timeout')
	const currentAfter = await store.loadSenderKeyState(built.peerKey)
	assert.equal(currentAfter?.iteration, TOTAL)
})

test('a genuine demoted chain still promotes through the fallback decrypt', async () => {
	const storeA = new InMemorySignalStore()
	const storeB = new InMemorySignalStore()
	const a = new EngineSignalProvider(storeA, { operationTimeoutMs: 60000 })
	const b = new EngineSignalProvider(storeB, { operationTimeoutMs: 60000 })
	const { distributionMessage } = await a.createGroupSession(GROUP)
	const dist = JSON.parse(dec(distributionMessage))
	await b.processGroupDistribution(GROUP, SENDER, distributionMessage)
	const m0 = await a.encryptForGroup(GROUP, enc('k2-m0'))
	const m1 = await a.encryptForGroup(GROUP, enc('k2-m1'))
	await b.decryptFromGroup(GROUP, SENDER, m0)
	// A fork resync past the budget demotes the genuine chain.
	const { createHash } = await import('node:crypto')
	const forkDist = enc(
		JSON.stringify({
			v: 1,
			keyId: dist.keyId,
			iteration: 200000,
			chainKey: createHash('sha256').update('fix1728-fork-chain').digest().toString('base64'),
			signingPublicKey: dist.signingPublicKey
		})
	)
	await b.processGroupDistribution(GROUP, SENDER, forkDist)
	const decrypted = await settle(b.decryptFromGroup(GROUP, SENDER, m1))
	assert.equal(decrypted.ok, true, 'the fallback chain opens the genuine traffic')
	assert.equal(dec(decrypted.value), 'k2-m1')
	const senderAddress = parsePeerId(SENDER).address
	const current = await storeB.loadSenderKeyState(`peer:${GROUP}:${senderAddress}`)
	assert.equal(current.iteration, 2, 'promotion installed the genuine chain')
})
