// fix1899 (HB-1015 addendum 66): a loadSenderKeyState
// answer of false/null read as absent (the absent answer
// is undefined), so createGroupSession minted a new chain
// over the distributed one. A false/null answer now
// rejects like a throw (signal/store-failed); undefined
// stays absent. Fully offline.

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

const GROUP = '120363000000000001@g.us'

for (const ack of [false, null]) {
	test(`fix1899: a loadSenderKeyState answer of ${String(ack)} refuses store-failed, chain intact`, async () => {
		const inner = new InMemorySignalStore()
		const first = await new EngineSignalProvider(inner).createGroupSession(GROUP)
		const provider = new EngineSignalProvider(wrapStore(inner, { loadSenderKeyState: async () => ack }))
		await assert.rejects(provider.createGroupSession(GROUP), (err) => err.code === 'signal/store-failed')
		const after = await new EngineSignalProvider(inner).createGroupSession(GROUP)
		assert.equal(after.keyId, first.keyId, 'the distributed chain was not replaced')
	})
}

test('fix1899 control: an absent sender-key state still mints and persists', async () => {
	const inner = new InMemorySignalStore()
	const first = await new EngineSignalProvider(inner).createGroupSession(GROUP)
	const second = await new EngineSignalProvider(inner).createGroupSession(GROUP)
	assert.equal(second.keyId, first.keyId)
})
