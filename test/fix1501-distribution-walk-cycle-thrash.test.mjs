// fix1501-distribution-walk-cycle-thrash.test.mjs — HB-1048
// addendum 10 (batch 3.0.31 item 33): a 9-target cycle of
// forged distributions thrashed the 8-slot walk cache and
// refusal memo (FIFO, no recency refresh, no prefix reuse),
// re-paying a ~100k-step walk per stanza forever. Walk and
// memo hits now refresh recency, and walks resume from the
// furthest cached walk / ladder rung of the same chain at or
// below the target. Steps are counted at the stepChain seam.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const GROUP = '120363003@g.us'
const SENDER = '628222.0'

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

const setup = async () => {
	const alice = new EngineSignalProvider(new InMemorySignalStore())
	const bob = new EngineSignalProvider(new InMemorySignalStore())
	const created = await alice.createGroupSession(GROUP)
	await bob.processGroupDistribution(GROUP, SENDER, created.distributionMessage)
	const envelope = JSON.parse(Buffer.from(created.distributionMessage).toString('utf8'))
	const forged = (iteration, seed) =>
		Buffer.from(
			JSON.stringify({
				...envelope,
				iteration,
				chainKey: Buffer.from(Uint8Array.from({ length: 32 }, (_, i) => ((i * 7 + seed) % 251) + 1)).toString('base64')
			}),
			'utf8'
		)
	return { alice, bob, forged }
}

test('9-target cycle: second cycle resumes instead of re-walking', async () => {
	const { bob, forged } = await setup()
	const steps = countSteps(bob)
	const targets = [99992, 99993, 99994, 99995, 99996, 99997, 99998, 99999, 100000]
	const cycles = []
	for (let cycle = 0; cycle < 2; cycle += 1) {
		const perTarget = []
		for (const t of targets) {
			steps.reset()
			const r = await attempt(() => bob.processGroupDistribution(GROUP, SENDER, forged(t, t % 97)))
			assert.equal(r.code, 'signal/distribution-mismatch')
			perTarget.push(steps.count)
		}
		cycles.push(perTarget)
	}
	steps.restore()
	const [c1, c2] = cycles
	assert.ok(c1[0] >= 99992, `first target walks the full gap (steps=${c1[0]})`)
	assert.ok(
		c1.slice(1).every((s) => s <= 10),
		`later cycle-1 targets resume from the prefix (steps=${c1.join(',')})`
	)
	const c2Total = c2.reduce((sum, s) => sum + s, 0)
	assert.ok(c2Total < 20_000, `cycle 2 must not re-walk per stanza (total=${c2Total}, steps=${c2.join(',')})`)
})

test('prefix reuse: a smaller target after a larger cached walk resumes from a rung', async () => {
	const { bob, forged } = await setup()
	const steps = countSteps(bob)
	steps.reset()
	await attempt(() => bob.processGroupDistribution(GROUP, SENDER, forged(100000, 5)))
	assert.ok(steps.count >= 100000)
	steps.reset()
	const r = await attempt(() => bob.processGroupDistribution(GROUP, SENDER, forged(99999, 6)))
	steps.restore()
	assert.equal(r.code, 'signal/distribution-mismatch')
	assert.ok(steps.count <= 4096, `99999 must resume from the ladder (steps=${steps.count}, pre-fix >=99999)`)
})

test('control: identical repeat answers from the refusal memo; genuine distribution accepted', async () => {
	const { alice, bob, forged } = await setup()
	const steps = countSteps(bob)
	steps.reset()
	await attempt(() => bob.processGroupDistribution(GROUP, SENDER, forged(100000, 5)))
	const first = steps.count
	steps.reset()
	const repeat = await attempt(() => bob.processGroupDistribution(GROUP, SENDER, forged(100000, 5)))
	steps.restore()
	assert.ok(first >= 100000)
	assert.equal(steps.count, 0)
	assert.equal(repeat.code, 'signal/distribution-mismatch')

	for (let i = 0; i < 5; i += 1) await alice.encryptForGroup(GROUP, new TextEncoder().encode(`m${i}`))
	const genuine = (await alice.createGroupSession(GROUP)).distributionMessage
	const accepted = await attempt(() => bob.processGroupDistribution(GROUP, SENDER, genuine))
	assert.equal(accepted.ok, true, 'genuine advanced distribution still accepted')
})
