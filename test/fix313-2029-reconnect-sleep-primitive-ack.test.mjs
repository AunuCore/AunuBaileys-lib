// fix2029 (HB-676 addendum 230): a primitive/array backoff
// sleep ack read as slept. It now fails like false/null;
// void/object acks stay lawful.

import assert from 'node:assert/strict'
import test from 'node:test'

import { createReconnectManager } from '../dist/esm/services/reconnect-manager.js'

const tick = () => new Promise((resolve) => setImmediate(resolve))

const makeManager = (sleepAck) => {
	let factoryCalls = 0
	let giveUps = 0
	const manager = createReconnectManager({
		connect() {
			factoryCalls += 1
			return {
				events: { on: () => () => {} },
				connect: async () => { throw new Error('connect boom') },
				end: async () => {}
			}
		},
		onGiveUp() { giveUps += 1 },
		sleep: async () => sleepAck,
		maxAttempts: 3,
		antiBan: false
	})
	return { manager, counts: () => ({ factoryCalls, giveUps }) }
}

for (const ack of [0, '', 'ERR', true, Number.NaN, []]) {
	test(`fix2029: a sleep ack of ${String(ack)} gives up after one attempt`, async () => {
		const { manager, counts } = makeManager(ack)
		const started = manager.start()
		started.catch(() => {})
		for (let i = 0; i < 300 && counts().giveUps === 0; i += 1) await tick()
		assert.equal(counts().factoryCalls, 1, 'the refused sleep does not loop the backoff')
		assert.equal(counts().giveUps, 1)
		await manager.dispose()
	})
}

test('fix2029 control: a void sleep ack spends the whole budget', async () => {
	const { manager, counts } = makeManager(undefined)
	const started = manager.start()
	started.catch(() => {})
	for (let i = 0; i < 300 && counts().giveUps === 0; i += 1) await tick()
	assert.equal(counts().factoryCalls, 3)
	assert.equal(counts().giveUps, 1)
	await manager.dispose()
})
