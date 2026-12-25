// fix2576 (HB-791 addendum 7): a lawful socket inside a
// factory Promise carrying a definitive refusal field on
// the Promise object itself was connected and the loop
// stayed up — the settled socket was judged (fix2207),
// the carrier was not. It is now a failed attempt, like
// the error-only answer already was. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { createReconnectManager } from '../dist/esm/services/reconnect-manager.js'

const tick = () => new Promise((resolve) => setImmediate(resolve))
const definitive = (value, extra) => Object.assign(Promise.resolve(value), extra)

const makeManager = (decorate) => {
	let factoryCalls = 0
	let socketConnects = 0
	let giveUps = 0
	const manager = createReconnectManager({
		connect() {
			factoryCalls += 1
			const socket = {
				events: { on: () => () => {} },
				connect: async () => {
					socketConnects += 1
				},
				end: async () => {}
			}
			return decorate(socket)
		},
		onGiveUp() {
			giveUps += 1
		},
		sleep: async () => {},
		maxAttempts: 2,
		antiBan: false
	})
	return { manager, counts: () => ({ factoryCalls, socketConnects, giveUps }) }
}

const runToGiveUp = async ({ manager, counts }) => {
	const started = manager.start()
	started.catch(() => {})
	for (let i = 0; i < 300 && counts().giveUps === 0; i += 1) await tick()
	assert.equal(counts().factoryCalls, 2)
	assert.equal(counts().socketConnects, 0, 'the refused socket is never connected')
	assert.equal(counts().giveUps, 1)
	assert.equal(manager.running, false)
	await manager.dispose()
}

for (const extra of [{ error: 'refused' }, { acknowledged: false }, { errors: ['refused'] }]) {
	test(`fix2576: a definitive factory Promise (${JSON.stringify(extra)}) is a failed attempt`, async () => {
		await runToGiveUp(makeManager((socket) => definitive(socket, extra)))
	})
}

test('fix2576 contrast: an error-only factory answer is a failed attempt', async () => {
	await runToGiveUp(makeManager(() => Promise.resolve({ error: 'refused' })))
})

test('fix2576 control: a factory Promise with empty error spellings connects and stays running', async () => {
	for (const extra of [{ acknowledged: true, error: 0, errors: [] }, { error: '' }]) {
		const { manager, counts } = makeManager((socket) => definitive(socket, extra))
		await manager.start()
		assert.equal(manager.running, true)
		assert.equal(counts().factoryCalls, 1)
		assert.equal(counts().socketConnects, 1)
		assert.equal(counts().giveUps, 0)
		await manager.dispose()
	}
})
