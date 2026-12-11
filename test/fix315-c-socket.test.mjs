// fix315-c-socket.test.mjs — 3.0.15 regression tests (heartbeat
// run-2555, socket/pairing focus):
// - HB-676 add. 30: host-injection residue — async onSocket /
//   onGiveUp hooks rejecting became unhandled rejections, a
//   throwing PairingMachine clock escaped raw, and a throwing
//   watchdog bus.emit burned the deaf/recovered report and threw
//   raw (uncaught from the interval).
// Fully offline; fake sockets/buses only.

import assert from 'node:assert/strict'
import test from 'node:test'

import { PairingMachine } from '../dist/esm/kernel/session/pairing.js'
import { createReconnectManager } from '../dist/esm/services/reconnect-manager.js'
import { SessionWatchdogService } from '../dist/esm/services/session-watchdog.js'

const tick = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms))

const makeSocket = () => {
	let closeHandler
	return {
		events: {
			on: (_event, handler) => {
				closeHandler = handler
				return () => {}
			}
		},
		connect: async () => {
			setTimeout(() => closeHandler({ unexpected: false }), 1)
		},
		end: async () => {}
	}
}

test('HB-676 add. 30: async onSocket rejection is isolated, sync control unchanged', async () => {
	let unhandled = 0
	const onUnhandled = () => {
		unhandled += 1
	}
	process.on('unhandledRejection', onUnhandled)
	try {
		for (const onSocket of [
			() => {
				throw new Error('sync')
			},
			async () => {
				throw new Error('async')
			}
		]) {
			const manager = createReconnectManager({ connect: () => makeSocket(), onSocket, sleep: async () => {} })
			await manager.start()
			await tick()
			assert.equal(manager.attempts, 1)
			await manager.dispose()
		}
		await tick()
		assert.equal(unhandled, 0)
	} finally {
		process.off('unhandledRejection', onUnhandled)
	}
})

test('HB-676 add. 30: async onGiveUp rejection is isolated, sync control unchanged', async () => {
	let unhandled = 0
	const onUnhandled = () => {
		unhandled += 1
	}
	process.on('unhandledRejection', onUnhandled)
	try {
		for (const onGiveUp of [
			() => {
				throw new Error('sync')
			},
			async () => {
				throw new Error('async')
			}
		]) {
			const manager = createReconnectManager({
				connect: () => {
					throw new Error('factory')
				},
				maxAttempts: 1,
				onGiveUp,
				sleep: async () => {}
			})
			await manager.start()
			await tick()
			assert.equal(manager.running, false)
			await manager.dispose()
		}
		await tick()
		assert.equal(unhandled, 0)
	} finally {
		process.off('unhandledRejection', onUnhandled)
	}
})

test('HB-676 add. 30: a throwing PairingMachine clock degrades to the wall clock', () => {
	const healthy = new PairingMachine({ now: () => 2000 })
	healthy.restoreAttemptWindow({ attempts: 1, windowStartedAt: 1000 })
	assert.equal(healthy.attempts, 1)
	assert.equal(healthy.state, 'idle')

	const throwing = new PairingMachine({
		now: () => {
			throw new Error('clock boom')
		}
	})
	throwing.restoreAttemptWindow({ attempts: 1, windowStartedAt: 1000 })
	assert.equal(throwing.state, 'idle')
})

test('HB-676 add. 30: a throwing watchdog emit burns no report and throws nothing', async () => {
	const events = []
	let now = 0
	const healthy = new SessionWatchdogService({
		bus: { emit: (name, payload) => events.push(`${name}:${payload.state}`) },
		quietAfterMs: 1000,
		now: () => now
	})
	now = 2000
	assert.equal(healthy.checkNow(), true)
	assert.deepEqual(events, ['session.watchdog:deaf'])
	healthy.dispose()

	now = 0
	let emitThrows = true
	const delivered = []
	const watchdog = new SessionWatchdogService({
		bus: {
			emit: (name, payload) => {
				if (emitThrows) {
					throw new Error('emit boom')
				}
				delivered.push(`${name}:${payload.state}`)
			}
		},
		quietAfterMs: 1000,
		checkIntervalMs: 5,
		now: () => now
	})
	now = 2000
	assert.equal(watchdog.checkNow(), false, 'a failed deaf emit reports false, not a raw throw')
	assert.equal(watchdog.getState().firedForEpisode, false, 'the episode is not burned')
	emitThrows = false
	assert.equal(watchdog.checkNow(), true, 'the next check retries and delivers the deaf report')
	assert.deepEqual(delivered, ['session.watchdog:deaf'])
	emitThrows = true
	watchdog.markInbound()
	assert.equal(watchdog.getState().firedForEpisode, true, 'a failed recovered emit keeps the episode fired')
	emitThrows = false
	watchdog.markInbound()
	assert.equal(watchdog.getState().firedForEpisode, false)
	assert.deepEqual(delivered, ['session.watchdog:deaf', 'session.watchdog:recovered'])
	watchdog.dispose()

	let uncaught = 0
	const onUncaught = () => {
		uncaught += 1
	}
	process.on('uncaughtException', onUncaught)
	try {
		const intervalWatchdog = new SessionWatchdogService({
			bus: {
				emit: () => {
					throw new Error('emit boom')
				}
			},
			quietAfterMs: 1,
			checkIntervalMs: 5
		})
		intervalWatchdog.start()
		await tick(40)
		intervalWatchdog.dispose()
		assert.equal(uncaught, 0)
		assert.equal(intervalWatchdog.getState().firedForEpisode, false)
	} finally {
		process.off('uncaughtException', onUncaught)
	}
})
