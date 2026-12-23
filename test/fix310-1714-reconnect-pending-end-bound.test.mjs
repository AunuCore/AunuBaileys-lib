// fix1714 (HB-798 addendum 5): awaitPendingEnds waited without any
// bound on the raw end() settlement, so an end() that never settles
// parked the reconnect loop forever — the factory never ran again and
// onGiveUp never fired. The wait is now bounded per socket
// (endTimeoutMs past the wait endQuietly already spent); past the
// bound the replacement is built instead of parking.
import assert from 'node:assert/strict'
import test from 'node:test'

import { createReconnectManager } from '../dist/esm/services/reconnect-manager.js'

const sleepReal = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const pollUntil = async (predicate, timeoutMs) => {
	const deadline = Date.now() + timeoutMs
	while (Date.now() < deadline) {
		if (predicate()) {
			return true
		}

		await sleepReal(5)
	}

	return predicate()
}

const makeSocket = ({ onConnect, endImpl }) => {
	const closeHandlers = new Set()
	const socket = {
		events: {
			on: (event, handler) => {
				if (event === 'close') {
					closeHandlers.add(handler)
				}

				return () => {
					closeHandlers.delete(handler)
				}
			}
		},
		connect: () => onConnect(socket),
		end: endImpl,
		emitClose: (info) => {
			for (const handler of [...closeHandlers]) {
				handler(info)
			}
		}
	}
	return socket
}

const recordingSleep = (delays) => (ms) => {
	delays.push(ms)
	return new Promise((resolve) => setImmediate(resolve))
}

test('fix1714: an end() that never settles no longer wedges the loop', async () => {
	const delays = []
	let factoryCalls = 0
	let giveUps = 0
	const manager = createReconnectManager({
		connect: () => {
			factoryCalls += 1
			return makeSocket({
				onConnect: () => Promise.reject(new Error('connect refused')),
				endImpl: () => new Promise(() => {})
			})
		},
		sleep: recordingSleep(delays),
		maxAttempts: 3,
		endTimeoutMs: 50,
		antiBan: false,
		onGiveUp: () => {
			giveUps += 1
		}
	})
	try {
		void manager.start()
		assert.equal(await pollUntil(() => giveUps >= 1, 3000), true, 'the loop must reach its give-up')
		assert.equal(factoryCalls, 3, 'replacements are built past the pending-end bound')
		assert.deepEqual(delays, [1000, 2000])
	} finally {
		await manager.dispose()
	}
})

test('fix1714 control: an end() settling inside the bound keeps the loop moving', async () => {
	const delays = []
	let factoryCalls = 0
	let giveUps = 0
	const manager = createReconnectManager({
		connect: () => {
			factoryCalls += 1
			return makeSocket({
				onConnect: () => Promise.reject(new Error('connect refused')),
				endImpl: () => sleepReal(20)
			})
		},
		sleep: recordingSleep(delays),
		maxAttempts: 3,
		endTimeoutMs: 50,
		antiBan: false,
		onGiveUp: () => {
			giveUps += 1
		}
	})
	try {
		void manager.start()
		assert.equal(await pollUntil(() => giveUps >= 1, 3000), true)
		assert.equal(factoryCalls, 3)
		assert.deepEqual(delays, [1000, 2000])
	} finally {
		await manager.dispose()
	}
})
