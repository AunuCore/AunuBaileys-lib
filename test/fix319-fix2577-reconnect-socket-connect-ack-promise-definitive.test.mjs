// fix2577 (HB-676 addendum 286): a lawful ack inside a
// socket.connect Promise carrying a definitive refusal
// field on the Promise object itself read as connected —
// the settled ack was judged (fix2103), the carrier was
// not. It now fails the attempt, like the error-only ack
// already did. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { createReconnectManager } from '../dist/esm/services/reconnect-manager.js'

const tick = () => new Promise((resolve) => setImmediate(resolve))
const definitive = (value, extra) => Object.assign(Promise.resolve(value), extra)

const makeManager = (connectAck) => {
	let factoryCalls = 0
	let ends = 0
	let giveUps = 0
	const manager = createReconnectManager({
		connect() {
			factoryCalls += 1
			return {
				events: { on: () => () => {} },
				connect: () => connectAck(),
				end: async () => {
					ends += 1
				}
			}
		},
		onGiveUp() {
			giveUps += 1
		},
		sleep: async () => {},
		maxAttempts: 1,
		antiBan: false
	})
	return { manager, counts: () => ({ factoryCalls, ends, giveUps }) }
}

const runToGiveUp = async ({ manager, counts }) => {
	const started = manager.start()
	started.catch(() => {})
	for (let i = 0; i < 300 && counts().giveUps === 0; i += 1) await tick()
	assert.equal(counts().factoryCalls, 1)
	assert.equal(counts().ends, 1, 'the refused socket is ended')
	assert.equal(counts().giveUps, 1)
	assert.equal(manager.running, false)
	await manager.dispose()
}

for (const extra of [{ error: 'refused' }, { acknowledged: false }, { errors: ['refused'] }]) {
	test(`fix2577: a definitive connect ack Promise (${JSON.stringify(extra)}) fails the attempt`, async () => {
		await runToGiveUp(makeManager(() => definitive(undefined, extra)))
	})
}

test('fix2577 contrast: an error-only connect ack fails the attempt', async () => {
	await runToGiveUp(makeManager(async () => ({ error: 'refused' })))
})

test('fix2577 control: a connect ack Promise with empty error spellings settles start', async () => {
	for (const extra of [{ acknowledged: true, error: 0, errors: [] }, { error: '' }]) {
		const { manager, counts } = makeManager(() => definitive(undefined, extra))
		await manager.start()
		assert.equal(manager.running, true)
		assert.equal(counts().giveUps, 0)
		await manager.dispose()
	}
})
