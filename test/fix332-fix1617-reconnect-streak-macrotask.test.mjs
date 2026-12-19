// fix332-fix1617 — batch 3.0.32 item 49 (HB-992 addendum 7,
// run-3073): a connect-drop cycle whose connect consumed one
// macrotask (5 ms) counted as a lived session and reset the
// failure streak every cycle, so maxAttempts never landed and
// the loop spun at the base delay forever. A macrotask-touched
// cycle now earns the streak reset only past the stability
// floor; pure-microtask cycles keep the HB-992 addendum 3 /
// HB-985 settlement.

import assert from 'node:assert/strict'
import test, { after } from 'node:test'

import { createReconnectManager } from '../dist/esm/services/reconnect-manager.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const keepalive = setInterval(() => {}, 1000)
after(() => clearInterval(keepalive))

const waitFor = async (condition, timeoutMs = 4000) => {
	const deadline = Date.now() + timeoutMs
	while (Date.now() < deadline) {
		if (condition()) {
			return
		}

		await sleep(5)
	}

	throw new Error('waitFor timed out')
}

// A socket whose connect takes one macrotask (5 ms) and then
// drops: a real, short-lived session.
const macrotaskDropSocket = () => {
	const handlers = { close: new Set(), connection: new Set() }
	return {
		events: {
			on: (event, handler) => {
				handlers[event].add(handler)
				return () => handlers[event].delete(handler)
			}
		},
		connect: async () => {
			await sleep(5)
			setTimeout(() => {
				for (const handler of [...handlers.close]) {
					handler({ code: 500, unexpected: true })
				}
			}, 1)
		},
		end: async () => {}
	}
}

// The HB-985 shape: connect resolves and the close lands in
// microtasks; the wait that follows is a macrotask.
const microtaskDropSocket = () => {
	const handlers = { close: new Set(), connection: new Set() }
	return {
		events: {
			on: (event, handler) => {
				handlers[event].add(handler)
				return () => handlers[event].delete(handler)
			}
		},
		connect: async () => {
			queueMicrotask(() => {
				for (const handler of [...handlers.close]) {
					handler({ code: 500, unexpected: true })
				}
			})
		},
		end: async () => {}
	}
}

test('fix1617: macrotask connect-drop cycles spend the budget and give up', async () => {
	const delays = []
	const giveUps = []
	let built = 0
	const manager = createReconnectManager({
		connect: () => {
			built += 1
			return macrotaskDropSocket()
		},
		maxAttempts: 3,
		onGiveUp: (code) => giveUps.push(code),
		sleep: (ms) => {
			delays.push(ms)
			return new Promise((resolve) => setImmediate(resolve))
		}
	})
	try {
			await manager.start()
		await waitFor(() => giveUps.length >= 1)
		assert.deepEqual(giveUps, [500], 'the budget lands instead of resetting every cycle')
		assert.equal(built, 3, 'exactly maxAttempts sockets were built')
		assert.deepEqual(delays.slice(0, 2), [1000, 2000], 'backoff escalates instead of pinning at the base delay')
	} finally {
		await manager.dispose()
	}
})

test('fix1617: the HB-985 microtask cycle still resets after a macrotask wait', async () => {
	const giveUps = []
	let built = 0
	const manager = createReconnectManager({
		connect: () => {
			built += 1
			return microtaskDropSocket()
		},
		maxAttempts: 3,
		onGiveUp: (code) => giveUps.push(code),
		sleep: () => new Promise((resolve) => setImmediate(resolve))
	})
	try {
			await manager.start()
		await waitFor(() => built >= 5)
		assert.deepEqual(giveUps, [], 'connected microtask cycles do not spend the budget (HB-985)')
	} finally {
		await manager.dispose()
	}
})
