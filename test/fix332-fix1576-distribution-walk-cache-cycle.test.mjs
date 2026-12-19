// fix332-fix1576 — batch 3.0.32 item 8 (HB-1048 addendum
// 11, run-3071): the distribution refusal memo and walk
// cache held 8 slots per state key, so a peer cycling nine
// distinct refused targets evicted the first from both
// caches and every lap re-walked the full verification
// chain. The slots are widened (64 refusals, 32 walks)
// under the unchanged 1000 state-key budget, so a repeated
// target inside a realistic cycle answers from the memo
// with zero MAC steps. Fully offline; MAC steps are
// counted on the engine's own calculateMAC seam.

import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const require = createRequire(import.meta.url)
const libsignal = require('libsignal')

let mac1 = 0
const origMac = libsignal.crypto.calculateMAC
libsignal.crypto.calculateMAC = (key, data) => {
	if (data.length === 1) mac1 += 1
	return origMac(key, data)
}

const enc = new TextEncoder()
const dec = new TextDecoder()
const A_ID = '628111'
const GROUP = '123@g.us'
const verdict = async (promise) => {
	try {
		const value = await promise
		return { ok: true, value }
	} catch (err) {
		return { ok: false, code: err && err.code ? err.code : 'none' }
	}
}
const forgedChain = (i) => {
	const bytes = new Uint8Array(32)
	for (let j = 0; j < 32; j += 1) bytes[j] = ((i + 1) * 37 + j * 11 + 5) % 256
	return bytes
}

const walkScenario = async (cycleCount) => {
	const a = new EngineSignalProvider(new InMemorySignalStore())
	const b = new EngineSignalProvider(new InMemorySignalStore())
	const created = await a.createGroupSession(GROUP)
	const genuine = JSON.parse(dec.decode(created.distributionMessage))
	await b.processGroupDistribution(GROUP, A_ID, created.distributionMessage)
	const forged = (i) =>
		enc.encode(
			JSON.stringify({
				v: 1,
				keyId: genuine.keyId,
				iteration: 20000 + i,
				chainKey: Buffer.from(forgedChain(i)).toString('base64'),
				signingPublicKey: genuine.signingPublicKey
			})
		)
	const firstVerdicts = []
	for (let i = 0; i < cycleCount; i += 1) {
		mac1 = 0
		const v = await verdict(b.processGroupDistribution(GROUP, A_ID, forged(i)))
		firstVerdicts.push({ code: v.code, macSteps: mac1 })
	}
	mac1 = 0
	const repeatFirst = await verdict(b.processGroupDistribution(GROUP, A_ID, forged(0)))
	const repeatFirstSteps = mac1
	mac1 = 0
	const repeatLast = await verdict(b.processGroupDistribution(GROUP, A_ID, forged(cycleCount - 1)))
	const repeatLastSteps = mac1
	return { firstVerdicts, repeatFirst, repeatFirstSteps, repeatLast, repeatLastSteps }
}

test('fix1576: nine cycled refused targets still answer the first from the memo', async () => {
	const { firstVerdicts, repeatFirst, repeatFirstSteps, repeatLast, repeatLastSteps } = await walkScenario(9)
	for (const entry of firstVerdicts) {
		assert.equal(entry.code, 'signal/distribution-mismatch')
		assert.ok(entry.macSteps > 0, 'each distinct target is walked once')
	}
	assert.equal(repeatFirst.code, 'signal/distribution-mismatch')
	assert.equal(repeatFirstSteps, 0, 'the first target must survive the nine-target cycle in the memo')
	assert.equal(repeatLast.code, 'signal/distribution-mismatch')
	assert.equal(repeatLastSteps, 0)
})

test('fix1576 control: a two-target cycle answers repeats from the memo', async () => {
	const { repeatFirst, repeatFirstSteps, repeatLast, repeatLastSteps } = await walkScenario(2)
	assert.equal(repeatFirst.code, 'signal/distribution-mismatch')
	assert.equal(repeatFirstSteps, 0)
	assert.equal(repeatLast.code, 'signal/distribution-mismatch')
	assert.equal(repeatLastSteps, 0)
})
