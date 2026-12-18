// fix329-senderkey-sync-walk-checkpoint.test.mjs —
// batch 3.0.29 item 57 (HB-1048 addendum 8, fix1324): a
// demoted genuine duplicate slot whose chain cannot prove
// itself against the live chain re-walked the whole gap
// on every group decrypt — the 'left' verdict was never
// cached. The sync walk now checkpoints the furthest
// walked chain key per copy chain and resumes from it,
// so repeat decrypts cost the advance, not the gap.
// Fully offline. Chain steps are counted by wrapping the
// provider's stepChain for the duration of the case.

import assert from 'node:assert/strict'
import { createHmac, randomBytes } from 'node:crypto'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const GROUP = 'g1'
const GAP = 50_000

const countSteps = (provider) => {
	const proto = Object.getPrototypeOf(provider)
	const original = proto.stepChain
	let count = 0
	proto.stepChain = function (key) {
		count += 1
		return original.call(this, key)
	}
	return {
		get count() {
			return count
		},
		reset() {
			count = 0
		},
		restore() {
			proto.stepChain = original
		}
	}
}

test('fix1324: repeat decrypts resume the duplicate-slot sync walk instead of re-walking the gap', async () => {
	const step = (k) => createHmac('sha256', k).update(Buffer.from([0x02])).digest()
	const storeS = new InMemorySignalStore()
	const sender = new EngineSignalProvider(storeS)
	await sender.createGroupSession(GROUP)
	const own = await storeS.loadSenderKeyState(`own:${GROUP}`)
	let chainKey = Buffer.from(own.chainKey)
	for (let i = 0; i < GAP; i += 1) chainKey = step(chainKey)
	await storeS.saveSenderKeyState(`own:${GROUP}`, { ...own, iteration: GAP, chainKey: new Uint8Array(chainKey), skippedMessageKeys: [] })
	const dist = await sender.createGroupSession(GROUP)
	const cts = []
	for (let i = 0; i < 3; i += 1) cts.push(await sender.encryptForGroup(GROUP, new TextEncoder().encode(`m${i}`)))

	const storeR = new InMemorySignalStore()
	const receiver = new EngineSignalProvider(storeR)
	await receiver.processGroupDistribution(GROUP, 'alice', dist.distributionMessage)
	// The demoted copy: same key id and signing identity,
	// a fork chain at iteration 0 — every sync verdict is
	// 'left' after walking the gap.
	await storeR.saveSenderKeyState(`peer-previous:${GROUP}:alice.0`, {
		keyId: own.keyId,
		iteration: 0,
		chainKey: new Uint8Array(randomBytes(32)),
		signingPublicKey: own.signingPublicKey,
		skippedMessageKeys: []
	})
	const steps = countSteps(receiver)
	try {
		const plains = []
		const perDecrypt = []
		for (const ct of cts) {
			steps.reset()
			plains.push(new TextDecoder().decode(await receiver.decryptFromGroup(GROUP, 'alice', ct)))
			perDecrypt.push(steps.count)
		}
		assert.deepEqual(plains, ['m0', 'm1', 'm2'], 'every message still decrypts')
		assert.ok(perDecrypt[0] >= GAP, `the first sync pays the gap walk (steps=${perDecrypt[0]})`)
		assert.ok(perDecrypt[1] < 100, `the second decrypt resumes from the checkpoint (steps=${perDecrypt[1]})`)
		assert.ok(perDecrypt[2] < 100, `the third decrypt resumes from the checkpoint (steps=${perDecrypt[2]})`)
	} finally {
		steps.restore()
	}
})
