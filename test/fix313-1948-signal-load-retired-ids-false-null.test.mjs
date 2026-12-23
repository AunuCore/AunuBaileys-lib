// fix1948 (HB-695 addendum 19): a loadRetiredSenderKeyIds answer
// of false/null is a definitive refusal, not a corrupt slot — it
// used to hydrate an empty retired list and accept a retired-chain
// backlog distribution again. It now refuses store-failed;
// a corrupt-shaped slot still heals. Offline.
import assert from 'node:assert/strict'
import test from 'node:test'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const wrapStore = (inner, overrides) => new Proxy(inner, {
	get(target, prop) {
		if (prop in overrides) return overrides[prop]
		const value = target[prop]
		return typeof value === 'function' ? value.bind(target) : value
	}
})

const setup = async () => {
	const sender = new EngineSignalProvider(new InMemorySignalStore())
	const dist1 = await sender.createGroupSession('333@g.us')
	const dist2 = await sender.rotateGroupSession('333@g.us')
	const dist3 = await sender.rotateGroupSession('333@g.us')
	const inner = new InMemorySignalStore()
	const first = new EngineSignalProvider(inner)
	await first.processGroupDistribution('333@g.us', '628111.0', dist1.distributionMessage)
	await first.processGroupDistribution('333@g.us', '628111.0', dist2.distributionMessage)
	await first.processGroupDistribution('333@g.us', '628111.0', dist3.distributionMessage)
	return { inner, dist1 }
}

for (const answer of [false, null]) {
	test(`fix1948: load retired ids ${String(answer)} refuses the backlog store-failed`, async () => {
		const { inner, dist1 } = await setup()
		const provider = new EngineSignalProvider(wrapStore(inner, {
			loadRetiredSenderKeyIds: async () => answer
		}))
		await assert.rejects(
			provider.processGroupDistribution('333@g.us', '628111.0', dist1.distributionMessage),
			(err) => err.code === 'signal/store-failed'
		)
		const stored = await inner.loadRetiredSenderKeyIds('peer:333@g.us:628111.0')
		assert.ok(stored.includes(dist1.keyId), 'the retired list is intact')
	})
}

test('fix1948 control: the intact retired list refuses the backlog as stale', async () => {
	const { inner, dist1 } = await setup()
	const provider = new EngineSignalProvider(inner)
	await assert.rejects(
		provider.processGroupDistribution('333@g.us', '628111.0', dist1.distributionMessage),
		(err) => err.code === 'signal/distribution-stale'
	)
})

test('fix1948 control: a corrupt-shaped slot still heals instead of store-failed', async () => {
	const { inner, dist1 } = await setup()
	const seams = []
	const provider = new EngineSignalProvider(wrapStore(inner, {
		loadRetiredSenderKeyIds: async () => 'garbage'
	}), { onStoreFailure: (err) => seams.push(err) })
	// The heal proceeds on the in-memory list (the backlog lands)
	// and seams the corruption — never a store-failed refusal.
	await provider.processGroupDistribution('333@g.us', '628111.0', dist1.distributionMessage)
	assert.ok(seams.some((err) => err.code === 'signal/corrupt-sender-key-state'))
})
