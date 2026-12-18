// fix1236 (HB-695 add. 17): a retired-id list that was over-cap or
// carried one invalid entry was dropped whole at hydration, reopening
// retired-chain rollback. Valid ids are salvaged (newest cap kept).
import assert from 'node:assert/strict'
import test from 'node:test'
import { EngineSignalProvider } from '../dist/esm/signal/engine-provider.js'
import { InMemorySignalStore } from '../dist/esm/signal/memory-store.js'

const codeOf = async (fn) => {
	try { await fn(); return 'OK' } catch (err) { return err?.code ?? 'unknown' }
}

const setup = async () => {
	const sender = new EngineSignalProvider(new InMemorySignalStore())
	const dist1 = await sender.createGroupSession('333@g.us')
	const dist2 = await sender.rotateGroupSession('333@g.us')
	const dist3 = await sender.rotateGroupSession('333@g.us')
	const stateKey = 'peer:333@g.us:628111.0'
	const receiverWith = async (inject) => {
		const store = new InMemorySignalStore()
		const first = new EngineSignalProvider(store)
		await first.processGroupDistribution('333@g.us', '628111.0', dist1.distributionMessage)
		await first.processGroupDistribution('333@g.us', '628111.0', dist2.distributionMessage)
		await first.processGroupDistribution('333@g.us', '628111.0', dist3.distributionMessage)
		if (inject !== undefined) {
			store.retiredSenderKeyIds.set(stateKey, inject(dist1.keyId))
			return new EngineSignalProvider(store)
		}
		return first
	}
	return { dist1, receiverWith }
}

test('fix1236: over-cap list salvages the newest retired ids', async () => {
	const { dist1, receiverWith } = await setup()
	const receiver = await receiverWith((k1) => [...Array.from({ length: 64 }, (_, i) => 1000 + i), k1])
	assert.equal(await codeOf(() => receiver.processGroupDistribution('333@g.us', '628111.0', dist1.distributionMessage)), 'signal/distribution-stale')
})

test('fix1236: one invalid entry does not drop the valid retired ids', async () => {
	const { dist1, receiverWith } = await setup()
	const receiver = await receiverWith((k1) => [k1, -1])
	assert.equal(await codeOf(() => receiver.processGroupDistribution('333@g.us', '628111.0', dist1.distributionMessage)), 'signal/distribution-stale')
})

test('fix1236 control: intact retired list still refuses the rollback', async () => {
	const { dist1, receiverWith } = await setup()
	const receiver = await receiverWith(undefined)
	assert.equal(await codeOf(() => receiver.processGroupDistribution('333@g.us', '628111.0', dist1.distributionMessage)), 'signal/distribution-stale')
})
