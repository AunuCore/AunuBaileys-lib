// fix2174 (HB-695 addendum 20): a lawful retired-id list
// carrying a definitive field (a non-empty error, or
// acknowledged:false) became the authoritative retired set,
// because the definitive judgement only assessed non-array
// records — a lawful distribution was refused
// signal/distribution-stale on a read the store declared
// failed. The array arm now refuses signal/store-failed
// like the record arm. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const GROUP = '120363000000000000@g.us'
const SENDER = '6284002'

const wrapStore = (inner, overrides) => new Proxy(inner, {
	get(target, prop) {
		if (prop in overrides) return overrides[prop]
		const value = target[prop]
		return typeof value === 'function' ? value.bind(target) : value
	}
})

const setup = async (answer) => {
	const sender = new EngineSignalProvider(new InMemorySignalStore())
	const created = await sender.createGroupSession(GROUP)
	const receiver = new EngineSignalProvider(wrapStore(new InMemorySignalStore(), {
		loadRetiredSenderKeyIds: async () => (typeof answer === 'function' ? answer(created.keyId) : answer)
	}))
	return { receiver, created }
}

for (const field of ['error', 'acknowledged']) {
	test(`fix2174: a retired-id array with a definitive ${field} field refuses store-failed`, async () => {
		const { receiver, created } = await setup((keyId) => {
			const answer = [keyId]
			if (field === 'error') answer.error = 'store unavailable'
			else answer.acknowledged = false
			return answer
		})
		await assert.rejects(
			receiver.processGroupDistribution(GROUP, SENDER, created.distributionMessage),
			(err) => err.code === 'signal/store-failed'
		)
	})
}

test('fix2174 control: a plain retired-id list still refuses the distribution as stale', async () => {
	const { receiver, created } = await setup((keyId) => [keyId])
	await assert.rejects(
		receiver.processGroupDistribution(GROUP, SENDER, created.distributionMessage),
		(err) => err.code === 'signal/distribution-stale'
	)
})

test('fix2174 contrast: an error-only record still refuses store-failed', async () => {
	const { receiver, created } = await setup({ error: 'store unavailable' })
	await assert.rejects(
		receiver.processGroupDistribution(GROUP, SENDER, created.distributionMessage),
		(err) => err.code === 'signal/store-failed'
	)
})
