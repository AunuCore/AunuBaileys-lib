// fix310-1731-distribution-heal-past-resync-budget.test.mjs —
// HB-609 addendum 149 (batch 3.1.0 item 62, LOW): the
// signing-key heal arm stopped at the resync budget
// (100,000 steps) — a genuine re-distribution further ahead
// of a diverged stored signing key was refused
// distribution-mismatch and memoised, while the
// same-signing-key arm accepts an unverified resync past
// the same budget on the same sender-channel trust. Past
// the budget the heal now takes that trust too, keeping
// the stored chain position.

import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore, parsePeerId } from '../dist/esm/signal/index.js'

const enc = (s) => new TextEncoder().encode(s)
const dec = (b) => new TextDecoder().decode(b)
const GROUP = '120363@g.us'
const SENDER = '628111'
const currentKey = `peer:${GROUP}:${parsePeerId(SENDER).address}`

const settle = async (promise) => {
	try {
		return { ok: true, value: await promise }
	} catch (err) {
		return { ok: false, code: err && typeof err.code === 'string' ? err.code : 'NONE' }
	}
}

const stepChainKey = (chainKey, steps) => {
	let key = Buffer.from(chainKey)
	for (let i = 0; i < steps; i += 1) {
		key = createHmac('sha256', key).update(Buffer.from([0x02])).digest()
	}
	return key
}

const encodeDist = ({ keyId, iteration, chainKey, signingPublicKey }) =>
	enc(
		JSON.stringify({
			v: 1,
			keyId,
			iteration,
			chainKey: Buffer.from(chainKey).toString('base64'),
			signingPublicKey: Buffer.from(signingPublicKey).toString('base64')
		})
	)

const parseDist = (bytes) => {
	const parsed = JSON.parse(dec(bytes))
	return {
		keyId: parsed.keyId,
		iteration: parsed.iteration,
		chainKey: Buffer.from(parsed.chainKey, 'base64'),
		signingPublicKey: Buffer.from(parsed.signingPublicKey, 'base64')
	}
}

const wrongSigningKey = async () => {
	const other = new EngineSignalProvider(new InMemorySignalStore(), { operationTimeoutMs: 60000 })
	const { distributionMessage } = await other.createGroupSession('999888@g.us')
	return parseDist(distributionMessage).signingPublicKey
}

const corruptStoredSigning = async (store, wrongKey) => {
	const state = await store.loadSenderKeyState(currentKey)
	state.signingPublicKey = new Uint8Array(wrongKey)
	await store.saveSenderKeyState(currentKey, state)
}

const setupPair = async () => {
	const storeB = new InMemorySignalStore()
	const a = new EngineSignalProvider(new InMemorySignalStore(), { operationTimeoutMs: 60000 })
	const b = new EngineSignalProvider(storeB, { operationTimeoutMs: 60000 })
	const { distributionMessage } = await a.createGroupSession(GROUP)
	const d0 = parseDist(distributionMessage)
	await b.processGroupDistribution(GROUP, SENDER, distributionMessage)
	return { a, b, storeB, d0 }
}

test('control: a heal at exactly the budget walks and heals', async () => {
	const { a, b, storeB, d0 } = await setupPair()
	const m0 = await a.encryptForGroup(GROUP, enc('k1-control-m0'))
	await corruptStoredSigning(storeB, await wrongSigningKey())
	const dist = encodeDist({
		keyId: d0.keyId,
		iteration: 100000,
		chainKey: stepChainKey(d0.chainKey, 100000),
		signingPublicKey: d0.signingPublicKey
	})
	assert.equal((await settle(b.processGroupDistribution(GROUP, SENDER, dist))).ok, true)
	assert.equal(dec(await b.decryptFromGroup(GROUP, SENDER, m0)), 'k1-control-m0')
})

test('a genuine re-distribution past the budget heals the diverged signing key', async () => {
	const { a, b, storeB, d0 } = await setupPair()
	const m0 = await a.encryptForGroup(GROUP, enc('k1-treatment-m0'))
	await corruptStoredSigning(storeB, await wrongSigningKey())
	const dist = encodeDist({
		keyId: d0.keyId,
		iteration: 100001,
		chainKey: stepChainKey(d0.chainKey, 100001),
		signingPublicKey: d0.signingPublicKey
	})
	assert.equal((await settle(b.processGroupDistribution(GROUP, SENDER, dist))).ok, true, 'the heal is accepted')
	const stored = await storeB.loadSenderKeyState(currentKey)
	assert.ok(Buffer.from(stored.signingPublicKey).equals(Buffer.from(d0.signingPublicKey)), 'the signing key healed')
	assert.equal(stored.iteration, 0, 'the stored chain position is kept, not replaced')
	assert.equal(dec(await b.decryptFromGroup(GROUP, SENDER, m0)), 'k1-treatment-m0')
})

test('a snapshot re-distribution behind a far stored position heals past the budget too', async () => {
	const { b, storeB, d0 } = await setupPair()
	const stored = await storeB.loadSenderKeyState(currentKey)
	stored.iteration = 100001
	stored.chainKey = new Uint8Array(stepChainKey(d0.chainKey, 100001))
	stored.signingPublicKey = new Uint8Array(await wrongSigningKey())
	await storeB.saveSenderKeyState(currentKey, stored)
	const snapshot = encodeDist({
		keyId: d0.keyId,
		iteration: 0,
		chainKey: d0.chainKey,
		signingPublicKey: d0.signingPublicKey
	})
	assert.equal((await settle(b.processGroupDistribution(GROUP, SENDER, snapshot))).ok, true)
	const after = await storeB.loadSenderKeyState(currentKey)
	assert.ok(Buffer.from(after.signingPublicKey).equals(Buffer.from(d0.signingPublicKey)))
	assert.equal(after.iteration, 100001, 'the stored position stands')
})

test('control: an inconsistent distribution inside the budget keeps the forgery verdict', async () => {
	const { b, storeB, d0 } = await setupPair()
	await corruptStoredSigning(storeB, await wrongSigningKey())
	const forged = encodeDist({
		keyId: d0.keyId,
		iteration: 5,
		chainKey: stepChainKey(d0.chainKey, 999),
		signingPublicKey: d0.signingPublicKey
	})
	const verdict = await settle(b.processGroupDistribution(GROUP, SENDER, forged))
	assert.equal(verdict.code, 'signal/distribution-mismatch')
})
