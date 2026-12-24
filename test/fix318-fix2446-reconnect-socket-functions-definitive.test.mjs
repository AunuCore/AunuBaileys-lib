// fix2446 (HB-791 addendum 6): lawful socket functions
// (events.on / connect / end) and the unsubscribe they hand
// back, carrying definitive failure fields
// (acknowledged:false or a non-empty error/errors), were
// accepted and the loop ran identical to the control. They
// now fail the attempt on the same path a shapeless factory
// answer already took: the socket is never connected and
// the budget runs out. Fully offline; fake sockets only.

import assert from 'node:assert/strict'
import test from 'node:test'

import { createReconnectManager } from '../dist/esm/services/reconnect-manager.js'

const tick = () => new Promise((resolve) => setImmediate(resolve))
const withFields = (value, fields) => Object.assign(value, fields)

const runSocket = async (decorate) => {
	const counts = { factoryCalls: 0, connectCalls: 0, giveUps: [] }
	const manager = createReconnectManager({
		connect() {
			counts.factoryCalls += 1
			const socket = {
				events: { on: () => () => {} },
				connect: async () => {
					counts.connectCalls += 1
				},
				end: async () => {}
			}
			return decorate(socket)
		},
		onGiveUp: (code) => counts.giveUps.push(code),
		sleep: async () => {},
		maxAttempts: 2,
		antiBan: false
	})
	const started = manager.start()
	started.catch(() => {})
	for (let i = 0; i < 300 && counts.giveUps.length === 0 && manager.running; i += 1) await tick()
	const result = { ...counts, running: manager.running }
	await manager.dispose()
	return result
}

test('fix2446 control: a lawful socket connects and stays running', async () => {
	const counts = { factoryCalls: 0, connectCalls: 0, giveUps: [] }
	const manager = createReconnectManager({
		connect() {
			counts.factoryCalls += 1
			return {
				events: { on: () => withFields(() => {}, { error: '' }) },
				connect: async () => {
					counts.connectCalls += 1
				},
				end: async () => {}
			}
		},
		onGiveUp: (code) => counts.giveUps.push(code),
		sleep: async () => {},
		maxAttempts: 2,
		antiBan: false
	})
	await manager.start()
	assert.equal(manager.running, true)
	assert.deepEqual(counts, { factoryCalls: 1, connectCalls: 1, giveUps: [] })
	await manager.dispose()
})

for (const [label, decorate] of [
	['events.on error', (socket) => { socket.events.on = withFields(socket.events.on, { error: 'refused' }); return socket }],
	['connect acknowledged-false', (socket) => { socket.connect = withFields(socket.connect, { acknowledged: false }); return socket }],
	['end errors', (socket) => { socket.end = withFields(socket.end, { errors: ['refused'] }); return socket }],
	['unsubscribe error', (socket) => { socket.events.on = () => withFields(() => {}, { error: 'refused' }); return socket }],
	['unsubscribe acknowledged-false', (socket) => { socket.events.on = () => withFields(() => {}, { acknowledged: false }); return socket }]
]) {
	test(`fix2446: ${label} is a failed attempt, never connected`, async () => {
		assert.deepEqual(await runSocket(decorate), {
			factoryCalls: 2,
			connectCalls: 0,
			giveUps: [undefined],
			running: false
		})
	})
}
