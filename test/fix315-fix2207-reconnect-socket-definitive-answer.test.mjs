// fix2207 (HB-791 addendum 3): a factory socket carrying a
// definitive refusal field (acknowledged:false or a
// non-empty error), on the socket record or its nested
// events record, was connected anyway — the loop ran over
// a socket the factory declared failed. It is now a failed
// attempt, like the error-only answer already was.

import assert from 'node:assert/strict'
import test from 'node:test'

import { createReconnectManager } from '../dist/esm/services/reconnect-manager.js'

const tick = () => new Promise((resolve) => setImmediate(resolve))

const makeManager = (decorate) => {
	let factoryCalls = 0
	let giveUps = 0
	const manager = createReconnectManager({
		connect() {
			factoryCalls += 1
			const socket = {
				events: { on: () => () => {} },
				connect: async () => {},
				end: async () => {}
			}
			return decorate(socket)
		},
		onGiveUp() { giveUps += 1 },
		sleep: async () => {},
		maxAttempts: 2,
		antiBan: false
	})
	return { manager, counts: () => ({ factoryCalls, giveUps }) }
}

const runToGiveUp = async ({ manager, counts }) => {
	const started = manager.start()
	started.catch(() => {})
	for (let i = 0; i < 300 && counts().giveUps === 0; i += 1) await tick()
	assert.equal(counts().factoryCalls, 2)
	assert.equal(counts().giveUps, 1)
	assert.equal(manager.running, false)
	await manager.dispose()
}

for (const [label, decorate] of [
	['socket error', (socket) => Object.assign(socket, { error: 'refused' })],
	['socket acknowledged-false', (socket) => Object.assign(socket, { acknowledged: false })],
	['events error', (socket) => { socket.events.error = 'refused'; return socket }],
	['events acknowledged-false', (socket) => { socket.events.acknowledged = false; return socket }],
	['error-only contrast', () => ({ error: 'refused' })]
]) {
	test(`fix2207: a ${label} factory answer is a failed attempt`, async () => {
		await runToGiveUp(makeManager(decorate))
	})
}

test('fix2207 control: a lawful socket connects and stays running', async () => {
	for (const decorate of [
		(socket) => socket,
		(socket) => Object.assign(socket, { acknowledged: true, error: null }),
		(socket) => { socket.events.error = ''; return socket }
	]) {
		const { manager, counts } = makeManager(decorate)
		await manager.start()
		assert.equal(manager.running, true)
		assert.equal(counts().factoryCalls, 1)
		assert.equal(counts().giveUps, 0)
		await manager.dispose()
	}
})
