// fix2028 (HB-676 addendum 229): a primitive/array connect ack
// read as connected and parked the loop. It now fails the
// attempt like false/null; void/object acks stay lawful.

import assert from 'node:assert/strict'
import test from 'node:test'

import { createReconnectManager } from '../dist/esm/services/reconnect-manager.js'

const tick = () => new Promise((resolve) => setImmediate(resolve))

const makeManager = (connectAck) => {
	let factoryCalls = 0
	let giveUps = 0
	let ends = 0
	const manager = createReconnectManager({
		connect() {
			factoryCalls += 1
			return {
				events: { on: () => () => {} },
				connect: async () => connectAck,
				end: async () => { ends += 1 }
			}
		},
		onGiveUp() { giveUps += 1 },
		sleep: async () => {},
		maxAttempts: 2,
		antiBan: false
	})
	return { manager, counts: () => ({ factoryCalls, giveUps, ends }) }
}

for (const ack of [0, '', 'ERR', true, Number.NaN, []]) {
	test(`fix2028: a connect ack of ${String(ack)} spends the budget and gives up`, async () => {
		const { manager, counts } = makeManager(ack)
		const started = manager.start()
		started.catch(() => {})
		for (let i = 0; i < 300 && counts().giveUps === 0; i += 1) await tick()
		assert.equal(counts().factoryCalls, 2)
		assert.equal(counts().giveUps, 1)
		assert.equal(manager.running, false)
		await manager.dispose()
	})
}

test('fix2028 control: void and object connect acks settle start', async () => {
	for (const ack of [undefined, { id: 'x' }]) {
		const { manager, counts } = makeManager(ack)
		await manager.start()
		assert.equal(manager.running, true)
		assert.equal(counts().giveUps, 0)
		await manager.dispose()
	}
})
