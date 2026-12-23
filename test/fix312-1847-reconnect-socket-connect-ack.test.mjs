// fix1847 (HB-676 addendum 169): attemptOnce judged only
// settleWithin's ok flag and discarded the connect value,
// so a socket whose connect() resolved false/null settled
// start(), reset the streak and parked the loop on a close
// event a never-connected socket will not emit. A false/null
// ack is now a failed attempt on the throw path (teardown,
// end, backoff/budget); void/object acks stay lawful.
// Fully offline.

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
				end: async () => {
					ends += 1
				}
			}
		},
		onGiveUp() {
			giveUps += 1
		},
		sleep: async () => {},
		maxAttempts: 2,
		antiBan: false
	})
	return { manager, counts: () => ({ factoryCalls, giveUps, ends }) }
}

for (const ack of [false, null]) {
	test(`fix1847: a connect ack of ${String(ack)} spends the attempt budget and gives up`, async () => {
		const { manager, counts } = makeManager(ack)
		const started = manager.start()
		started.catch(() => {})
		for (let i = 0; i < 200 && counts().giveUps === 0; i += 1) {
			await tick()
		}

		assert.equal(counts().factoryCalls, 2, 'the refused connect retried like a throw')
		assert.equal(manager.attempts, 2)
		assert.equal(counts().giveUps, 1)
		assert.equal(manager.running, false)
		assert.ok(counts().ends >= 2, 'each refused socket was ended')
		await manager.dispose()
	})
}

test('fix1847 control: a void connect ack settles start and parks on close', async () => {
	const { manager, counts } = makeManager(undefined)
	await manager.start()
	assert.equal(manager.attempts, 1)
	assert.equal(manager.running, true)
	assert.equal(counts().giveUps, 0)
	await manager.dispose()
})
