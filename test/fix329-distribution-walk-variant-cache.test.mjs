// fix329-distribution-walk-variant-cache.test.mjs —
// batch 3.0.29 item 56 (HB-1048 addendum 7, fix1323): the
// distribution verification walk's outcome depends only on
// the stored chain and the claimed iteration, but the
// refusal memo keyed on the distribution's claimed chain
// key — a one-byte variant of a refused fork re-ran the
// full 100_000-step walk. The walk result is now cached
// per (stored chain, target iteration); variants compare
// against the cached walk, and a genuine distribution at
// the same iteration still verifies (with its derived
// skipped tail) from the cache.
// Fully offline. Chain steps are counted by wrapping the
// provider's stepChain for the duration of each case.

import assert from 'node:assert/strict'
import test from 'node:test'

import { buildOutgoing } from '../dist/esm/services/content.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const GROUP = '120363003@g.us'
const SENDER = '628222.0'
const FAR_ITERATION = 100_000
const enc = new TextEncoder()

const attempt = async (fn) => {
	try {
		return { ok: true, value: await fn() }
	} catch (err) {
		return { ok: false, code: err?.code ?? `RAW:${String(err)}` }
	}
}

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

const includesText = (bytes, text) => {
	const needle = enc.encode(text)
	for (let i = 0; i + needle.length <= bytes.length; i++) {
		if (needle.every((v, j) => bytes[i + j] === v)) return true
	}
	return false
}

test('fix1323: a one-byte chainKey variant of a refused fork is judged from the cached walk', async () => {
	const alice = new EngineSignalProvider(new InMemorySignalStore())
	const bob = new EngineSignalProvider(new InMemorySignalStore())
	const created = await alice.createGroupSession(GROUP)
	await bob.processGroupDistribution(GROUP, SENDER, created.distributionMessage)
	const envelope = JSON.parse(Buffer.from(created.distributionMessage).toString('utf8'))
	const variant = (chainKey) =>
		Buffer.from(
			JSON.stringify({ ...envelope, iteration: FAR_ITERATION, chainKey: Buffer.from(chainKey).toString('base64') }),
			'utf8'
		)
	const ck1 = Uint8Array.from({ length: 32 }, (_, i) => i + 99)
	const ck2 = new Uint8Array(ck1)
	ck2[0] ^= 1
	const steps = countSteps(bob)
	try {
		const first = await attempt(() => bob.processGroupDistribution(GROUP, SENDER, variant(ck1)))
		assert.equal(first.code, 'signal/distribution-mismatch')
		assert.ok(steps.count >= FAR_ITERATION, `the first fork pays the verification walk (steps=${steps.count})`)
		steps.reset()
		const second = await attempt(() => bob.processGroupDistribution(GROUP, SENDER, variant(ck2)))
		assert.equal(second.code, 'signal/distribution-mismatch', 'the variant keeps the mismatch verdict')
		assert.ok(steps.count < 100, `the variant must compare against the cached walk, not re-walk (steps=${steps.count})`)
	} finally {
		steps.restore()
	}
})

test('fix1323 control: a genuine distribution at the cached iteration verifies and decrypts', async () => {
	const aliceStore = new InMemorySignalStore()
	const alice = new EngineSignalProvider(aliceStore)
	const bob = new EngineSignalProvider(new InMemorySignalStore())
	const created = await alice.createGroupSession(GROUP)
	await bob.processGroupDistribution(GROUP, SENDER, created.distributionMessage)
	const envelope = JSON.parse(Buffer.from(created.distributionMessage).toString('utf8'))
	const fork = Buffer.from(
		JSON.stringify({
			...envelope,
			iteration: 5000,
			chainKey: Buffer.from(new Uint8Array(32).fill(7)).toString('base64')
		}),
		'utf8'
	)
	const refused = await attempt(() => bob.processGroupDistribution(GROUP, SENDER, fork))
	assert.equal(refused.code, 'signal/distribution-mismatch')
	// Park the sender at iteration 5000 on the genuine
	// chain and distribute there: the cached walk (stored
	// chain, 5000) must serve the genuine accept,
	// including the derived skipped tail.
	const { engine } = await import('../dist/esm/signal/engine-api.js')
	const own = await aliceStore.loadSenderKeyState(`own:${GROUP}`)
	let chainKey = own.chainKey
	for (let i = own.iteration; i < 5000; i++) {
		chainKey = new Uint8Array(engine.crypto.calculateMAC(Buffer.from(chainKey), Buffer.from([0x02])))
	}
	await aliceStore.saveSenderKeyState(`own:${GROUP}`, { ...own, iteration: 5000, chainKey, skippedMessageKeys: [] })
	const genuine = (await alice.createGroupSession(GROUP)).distributionMessage
	const heal = await attempt(() => bob.processGroupDistribution(GROUP, SENDER, genuine))
	assert.ok(heal.ok, `the genuine far distribution must verify from the cached walk (got ${heal.code})`)
	const ct = await alice.encryptForGroup(GROUP, buildOutgoing({ text: 'fix1323 far' }).protoBytes)
	const dec = await attempt(() => bob.decryptFromGroup(GROUP, SENDER, ct))
	assert.ok(dec.ok && includesText(dec.value, 'fix1323 far'), 'the far message decrypts from the verified chain')
})
