// fix1713 (HB-992 addendum 8): a pure-microtask connect-drop cycle
// behind a macrotask wait reset the failure streak every cycle — the
// addendum-7 stability floor was guarded to non-instant cycles, so a
// ~0 ms session reset while a 5 ms macrotask session was refused, and
// maxAttempts never landed. The floor now binds instant cycles too.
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

test('fix1713: microtask connect-drop cycles spend the attempt budget', async () => {
	const delays = []
	let factoryCalls = 0
	let giveUps = 0
	const manager = createReconnectManager({
		connect: () => {
			factoryCalls += 1
			if (factoryCalls >= 7) {
				return makeSocket({
					onConnect: () => new Promise(() => {}),
					endImpl: () => Promise.resolve()
				})
			}

			return makeSocket({
				onConnect: (socket) => {
					socket.emitClose({ unexpected: true, code: 408 })
					return Promise.resolve()
				},
				endImpl: () => Promise.resolve()
			})
		},
		sleep: recordingSleep(delays),
		maxAttempts: 3,
		antiBan: false,
		onGiveUp: () => {
			giveUps += 1
		}
	})
	try {
		await manager.start()
		assert.equal(await pollUntil(() => giveUps >= 1, 3000), true, 'the budget must land: onGiveUp fires')
		assert.equal(factoryCalls, 3, 'no cycle past maxAttempts is built')
		assert.deepEqual(delays, [1000, 1000, 1000], 'connected cycles wait the base delay; the charge lands at settlement')
	} finally {
		await manager.dispose()
	}
})

test('fix1713 control: a 10 ms macrotask session still spends the budget', async () => {
	const delays = []
	let factoryCalls = 0
	let giveUps = 0
	const manager = createReconnectManager({
		connect: () => {
			factoryCalls += 1
			return makeSocket({
				onConnect: (socket) => {
					setTimeout(() => socket.emitClose({ unexpected: true, code: 408 }), 10)
					return Promise.resolve()
				},
				endImpl: () => Promise.resolve()
			})
		},
		sleep: recordingSleep(delays),
		maxAttempts: 3,
		antiBan: false,
		onGiveUp: () => {
			giveUps += 1
		}
	})
	try {
		await manager.start()
		assert.equal(await pollUntil(() => giveUps >= 1, 3000), true)
		assert.equal(factoryCalls, 3)
		assert.deepEqual(delays, [1000, 2000])
	} finally {
		await manager.dispose()
	}
})
