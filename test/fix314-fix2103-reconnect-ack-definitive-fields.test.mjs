// fix2103 (HB-676 addendum 244): a connect/sleep result
// record carrying acknowledged:false or a non-empty error
// field read as connected/slept — the loop parked awaiting
// a close that never comes, or skipped the backoff. It now
// fails like false/null; lawful record acks stay lawful.

import assert from 'node:assert/strict'
import test from 'node:test'

import { createReconnectManager } from '../dist/esm/services/reconnect-manager.js'

const tick = () => new Promise((resolve) => setImmediate(resolve))
const DEFINITIVE = [
	['acknowledged-false', { acknowledged: false }],
	['error-record', { error: 'refused' }]
]

const makeConnectManager = (connectAck) => {
	let factoryCalls = 0
	let giveUps = 0
	const manager = createReconnectManager({
		connect() {
			factoryCalls += 1
			return {
				events: { on: () => () => {} },
				connect: async () => connectAck,
				end: async () => {}
			}
		},
		onGiveUp() { giveUps += 1 },
		sleep: async () => {},
		maxAttempts: 2,
		antiBan: false
	})
	return { manager, counts: () => ({ factoryCalls, giveUps }) }
}

const makeSleepManager = (sleepAck) => {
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

for (const [label, ack] of DEFINITIVE) {
	test(`fix2103: a connect ${label} record spends the budget and gives up`, async () => {
		const { manager, counts } = makeConnectManager(ack)
		const started = manager.start()
		started.catch(() => {})
		for (let i = 0; i < 300 && counts().giveUps === 0; i += 1) await tick()
		assert.equal(counts().factoryCalls, 2)
		assert.equal(counts().giveUps, 1)
		assert.equal(manager.running, false)
		await manager.dispose()
	})

	test(`fix2103: a sleep ${label} record gives up after one attempt`, async () => {
		const { manager, counts } = makeSleepManager(ack)
		const started = manager.start()
		started.catch(() => {})
		for (let i = 0; i < 300 && counts().giveUps === 0; i += 1) await tick()
		assert.equal(counts().factoryCalls, 1, 'the refused sleep does not loop the backoff')
		assert.equal(counts().giveUps, 1)
		await manager.dispose()
	})
}

test('fix2103 control: lawful connect record acks settle start', async () => {
	for (const ack of [undefined, {}, { acknowledged: true }, { acknowledged: true, error: null }, { error: '' }, Object.defineProperty({}, 'error', { get() { throw new Error('boom') } })]) {
		const { manager, counts } = makeConnectManager(ack)
		await manager.start()
		assert.equal(manager.running, true)
		assert.equal(counts().giveUps, 0)
		await manager.dispose()
	}
})

test('fix2103 control: a lawful sleep record ack spends the whole budget', async () => {
	const { manager, counts } = makeSleepManager({ acknowledged: true, error: null })
	const started = manager.start()
	started.catch(() => {})
	for (let i = 0; i < 300 && counts().giveUps === 0; i += 1) await tick()
	assert.equal(counts().factoryCalls, 3)
	assert.equal(counts().giveUps, 1)
	await manager.dispose()
})
