// fix310-1685-distribution-walk-abandon-checkpoint.test.mjs
// HB-1059 addendum 15 (fix1685, batch 3.1.0 item 17): the
// distribution verification walks (the merge walk, the cached
// heal/ancestor walk, and the duplicate synchronise walk) ran
// up to MAX_DISTRIBUTION_RESYNC_STEPS with event-loop yields
// but no abandonment checkpoint. A far-jump distribution's
// walk outlived the caller's bound and kept holding the
// peer-group chain as a zombie, so the next trivial operation
// on the chain also answered lock-timeout. The walks now
// checkpoint abandonment at their yield cadence and settle
// with the structured lock-timeout, keeping the rungs already
// recorded so a retry resumes instead of restarting.

import assert from 'node:assert/strict'
import test from 'node:test'
import { createHmac } from 'node:crypto'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const GROUP = '120363123456789@g.us'
const A_ID = '628111'
const enc = new TextEncoder()
const dec = new TextDecoder()
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const settle = async (promise) => {
	try {
		return { ok: true, value: await promise }
	} catch (err) {
		return { ok: false, code: err?.code ?? `RAW:${String(err)}` }
	}
}

const stepChainKey = (chainKey) => createHmac('sha256', chainKey).update(Buffer.from([0x02])).digest()
const steppedDistribution = (distribution, targetIteration) => {
	const payload = JSON.parse(dec.decode(distribution))
	let chainKey = Buffer.from(payload.chainKey, 'base64')
	for (let at = payload.iteration; at < targetIteration; at += 1) {
		chainKey = stepChainKey(chainKey)
	}
	payload.iteration = targetIteration
	payload.chainKey = chainKey.toString('base64')
	return enc.encode(JSON.stringify(payload))
}
const garbageGroupBody = enc.encode(JSON.stringify({ v: 1, keyId: 1, iteration: 0, ciphertext: 'AAAA', signature: 'AAAA' }))

// The chain is free when the FIRST trivial operation after
// abandonment answers on its merits: its own start deadline
// is one bound past enqueue, and pre-fix the zombie walk
// held the chain for the whole 100k-step walk (orders of
// magnitude past one bound), so that first attempt always
// answered lock-timeout. A CPU spike can still starve one
// post-fix attempt past its deadline, so the scenario
// repeats on fresh receivers and any clean run proves the
// chain frees; pre-fix no run can pass.
const firstTrivialOpAnswersOnMerits = async (receiver) => {
	const attempt = await settle(receiver.decryptFromGroup(GROUP, A_ID, garbageGroupBody))
	assert.ok(
		attempt.code === 'signal/invalid-ciphertext' || attempt.code === 'signal/lock-timeout',
		`trivial operation verdict is merits or lock-timeout, got ${attempt.code}`
	)
	return attempt.code === 'signal/invalid-ciphertext'
}

const makeReceiver = async () => {
	const sender = new EngineSignalProvider(new InMemorySignalStore(), { operationTimeoutMs: 5000 })
	const { distributionMessage } = await sender.createGroupSession(GROUP)
	const receiverStore = new InMemorySignalStore()
	await new EngineSignalProvider(receiverStore, { operationTimeoutMs: 5000 }).identityKeyPair()
	const receiver = new EngineSignalProvider(receiverStore, { operationTimeoutMs: 30 })
	await receiver.processGroupDistribution(GROUP, A_ID, distributionMessage)
	return { receiver, receiverStore, distributionMessage }
}

test('HB-1059 addendum 15: a far-jump merge walk frees the chain at abandonment instead of holding it as a zombie', async () => {
	const control = await makeReceiver()
	const cFirst = await settle(control.receiver.processGroupDistribution(GROUP, A_ID, steppedDistribution(control.distributionMessage, 5)))
	assert.equal(cFirst.ok, true, 'control: a small jump verifies inside the bound')
	const cSecond = await settle(control.receiver.decryptFromGroup(GROUP, A_ID, garbageGroupBody))
	assert.equal(cSecond.code, 'signal/invalid-ciphertext', 'control: the trivial operation answers on its merits')

	let t
	let far
	let chainFree = false
	for (let scenario = 0; scenario < 3 && !chainFree; scenario += 1) {
		t = await makeReceiver()
		far = steppedDistribution(t.distributionMessage, 100000)
		const first = await settle(t.receiver.processGroupDistribution(GROUP, A_ID, far))
		assert.equal(first.code, 'signal/lock-timeout', 'treatment: the far walk still outlives the caller bound')
		chainFree = await firstTrivialOpAnswersOnMerits(t.receiver)
	}

	assert.equal(chainFree, true, 'treatment: the chain is free — the first trivial operation answers on its merits, not lock-timeout')
	const stored = await t.receiverStore.loadSenderKeyState(`peer:${GROUP}:628111.0`)
	assert.equal(stored?.iteration, 0, 'treatment: the abandoned walk persisted no advance')

	let landed = false
	for (let attempt = 0; attempt < 400 && !landed; attempt += 1) {
		const retry = await settle(t.receiver.processGroupDistribution(GROUP, A_ID, far))
		landed = retry.ok
		if (!landed) assert.equal(retry.code, 'signal/lock-timeout')
	}
	assert.equal(landed, true, 'treatment: retries resume from recorded rungs and eventually land the distribution')
	const storedFinal = await t.receiverStore.loadSenderKeyState(`peer:${GROUP}:628111.0`)
	assert.equal(storedFinal?.iteration, 100000)
})

test('HB-1059 addendum 15: the cached heal walk checkpoints abandonment the same way', async () => {
	const other = new EngineSignalProvider(new InMemorySignalStore(), { operationTimeoutMs: 5000 })
	const { distributionMessage: otherDistribution } = await other.createGroupSession(GROUP)
	let chainFree = false
	for (let scenario = 0; scenario < 3 && !chainFree; scenario += 1) {
		const t = await makeReceiver()
		const healPayload = JSON.parse(dec.decode(steppedDistribution(t.distributionMessage, 100000)))
		healPayload.signingPublicKey = JSON.parse(dec.decode(otherDistribution)).signingPublicKey
		const heal = enc.encode(JSON.stringify(healPayload))
		const first = await settle(t.receiver.processGroupDistribution(GROUP, A_ID, heal))
		assert.equal(first.code, 'signal/lock-timeout', 'treatment: the heal walk outlives the caller bound')
		chainFree = await firstTrivialOpAnswersOnMerits(t.receiver)
	}

	assert.equal(chainFree, true, 'treatment: the heal walk frees the chain at abandonment')
	await sleep(10)
})
