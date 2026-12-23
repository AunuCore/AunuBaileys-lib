// fix310-1732-ancestor-promotion-signing-heal.test.mjs —
// HB-609 addendum 150 (batch 3.1.0 item 63, LOW): the
// ancestor-promotion arm demanded senderKeySameIdentity
// before its chain walk, so a genuine fallback chain whose
// stored signing key had diverged could never promote
// through the standard snapshot re-distribution — while the
// merge arm healed the identical divergence. The walk
// itself proves the chain (forging it needs the chain key),
// so a landing walk now promotes with the distribution's
// signing key, healing the fallback.

import assert from 'node:assert/strict'
import { createHash, createHmac } from 'node:crypto'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore, parsePeerId } from '../dist/esm/signal/index.js'

const enc = (s) => new TextEncoder().encode(s)
const dec = (b) => new TextDecoder().decode(b)
const GROUP = '120363@g.us'
const SENDER = '628111'
const senderAddress = parsePeerId(SENDER).address
const currentKey = `peer:${GROUP}:${senderAddress}`
const fallbackKey = `peer-previous:${GROUP}:${senderAddress}`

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

const setupFork = async (corruptFallback) => {
	const storeB = new InMemorySignalStore()
	const a = new EngineSignalProvider(new InMemorySignalStore(), { operationTimeoutMs: 60000 })
	const b = new EngineSignalProvider(storeB, { operationTimeoutMs: 60000 })
	const { distributionMessage } = await a.createGroupSession(GROUP)
	const d0 = parseDist(distributionMessage)
	await b.processGroupDistribution(GROUP, SENDER, distributionMessage)
	const m0 = await a.encryptForGroup(GROUP, enc('k2-m0'))
	const m1 = await a.encryptForGroup(GROUP, enc('k2-m1'))
	await b.decryptFromGroup(GROUP, SENDER, m0)
	const forkDist = encodeDist({
		keyId: d0.keyId,
		iteration: 200000,
		chainKey: createHash('sha256').update('fix1732-fork-chain').digest(),
		signingPublicKey: d0.signingPublicKey
	})
	await b.processGroupDistribution(GROUP, SENDER, forkDist)
	if (corruptFallback) {
		const fallback = await storeB.loadSenderKeyState(fallbackKey)
		fallback.signingPublicKey = new Uint8Array(await wrongSigningKey())
		await storeB.saveSenderKeyState(fallbackKey, fallback)
	}
	return { b, storeB, d0, distributionMessage, m1 }
}

test('control: an intact fallback promotes through the ancestor re-distribution', async () => {
	const { b, distributionMessage, m1 } = await setupFork(false)
	assert.equal((await settle(b.processGroupDistribution(GROUP, SENDER, distributionMessage))).ok, true)
	assert.equal(dec(await b.decryptFromGroup(GROUP, SENDER, m1)), 'k2-m1')
})

test('a diverged fallback signing key heals through the ancestor walk and promotes', async () => {
	const { b, storeB, d0, distributionMessage, m1 } = await setupFork(true)
	assert.equal(
		(await settle(b.processGroupDistribution(GROUP, SENDER, distributionMessage))).ok,
		true,
		'the snapshot re-distribution promotes the genuine fallback'
	)
	assert.equal(dec(await b.decryptFromGroup(GROUP, SENDER, m1)), 'k2-m1')
	const current = await storeB.loadSenderKeyState(currentKey)
	assert.ok(Buffer.from(current.signingPublicKey).equals(Buffer.from(d0.signingPublicKey)), 'the promoted chain carries the healed signing key')
})

test('control: an ancestor distribution whose walk does not land keeps the refusal', async () => {
	const { b, d0 } = await setupFork(true)
	const forgedAncestor = encodeDist({
		keyId: d0.keyId,
		iteration: 0,
		chainKey: stepChainKey(d0.chainKey, 777),
		signingPublicKey: d0.signingPublicKey
	})
	const verdict = await settle(b.processGroupDistribution(GROUP, SENDER, forgedAncestor))
	assert.equal(verdict.ok, false, 'a chain key that cannot walk onto the fallback proves nothing')
})
