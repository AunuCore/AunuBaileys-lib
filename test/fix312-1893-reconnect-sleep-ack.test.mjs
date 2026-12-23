// fix1893 (HB-676 addendum 183): the reconnect wait counted
// any settled sleep as slept, so a sleep that waited and
// then answered false/null let the loop run on as if the
// backoff were lawful. A false/null ack now takes the throw
// path (observable give-up after the first attempt); a void
// ack stays slept. Fully offline.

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
				connect: async () => {
					throw new Error('connect refused')
				},
				end: async () => {}
			}
		},
		onGiveUp() {
			giveUps += 1
		},
		sleep: async () => {
			await tick()
			return sleepAck
		},
		maxAttempts: 3,
		antiBan: false
	})
	return { manager, counts: () => ({ factoryCalls, giveUps }) }
}

const runToGiveUp = async (manager, counts) => {
	const started = manager.start()
	started.catch(() => {})
	for (let i = 0; i < 200 && counts().giveUps === 0; i += 1) {
		await tick()
	}
}

for (const ack of [false, null]) {
	test(`fix1893: a sleep ack of ${String(ack)} gives up after the first attempt`, async () => {
		const { manager, counts } = makeManager(ack)
		await runToGiveUp(manager, counts)
		assert.equal(counts().factoryCalls, 1, 'the refused sleep does not buy more attempts')
		assert.equal(counts().giveUps, 1)
		assert.equal(manager.running, false)
		await manager.dispose()
	})
}

test('fix1893 control: a void sleep ack spends the whole attempt budget', async () => {
	const { manager, counts } = makeManager(undefined)
	await runToGiveUp(manager, counts)
	assert.equal(counts().factoryCalls, 3)
	assert.equal(counts().giveUps, 1)
	await manager.dispose()
})
