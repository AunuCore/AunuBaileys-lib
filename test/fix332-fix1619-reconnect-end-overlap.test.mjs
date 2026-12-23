// fix332-fix1619 — batch 3.0.32 item 51 (HB-798 addendum 4,
// run-3073): when endTimeoutMs elapsed, endQuietly returned as
// if the socket had ended while its end() was still running,
// and the loop built the replacement over the still-closing
// socket — two live sockets on one identity. The loop now
// waits out the tracked end settlement before building a
// replacement (dispose still returns at its bound).
// HB-798 addendum 5 (fix1714) bounds that wait at 2x
// endTimeoutMs: an end settling inside the bound is still
// waited out; past it the replacement builds instead of
// wedging on a hung end().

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

test('fix1619: an end settling inside the pending-end bound is waited out before the replacement builds', async () => {
	const order = []
	let built = 0
	const makeSocket = (isFirst) => {
		const handlers = { close: new Set(), connection: new Set() }
		return {
			events: {
				on: (event, handler) => {
					handlers[event].add(handler)
					return () => handlers[event].delete(handler)
				}
			},
			connect: async () => {
				if (isFirst) {
					queueMicrotask(() => {
						for (const handler of [...handlers.close]) {
							handler({ code: 500, unexpected: true })
						}
					})
					return
				}

				throw new Error('replacement connect fails')
			},
			end: async () => {
				if (isFirst) {
					// Settles after the 100 ms end bound but inside
					// the 2x pending-end deadline (HB-798 add. 5).
					await sleep(150)
					order.push('end1-settled')
				}
			}
		}
	}
	const manager = createReconnectManager({
		connect: () => {
			built += 1
			if (built === 2) {
				order.push('socket2-built')
			}

			return makeSocket(built === 1)
		},
		endTimeoutMs: 100,
		maxAttempts: 2,
		sleep: () => new Promise((resolve) => setImmediate(resolve))
	})
	try {
		await manager.start()
		await waitFor(() => order.includes('socket2-built'))
		assert.deepEqual(order.slice(0, 2), ['end1-settled', 'socket2-built'], 'no replacement over a still-closing socket')
	} finally {
		await manager.dispose()
	}
})

test('fix1619: an end outliving the pending-end bound does not wedge the loop (HB-798 add. 5)', async () => {
	// HB-798 addendum 5 (fix1714): the pending-end wait is
	// bounded at 2x endTimeoutMs — past it the replacement
	// builds over the still-closing socket instead of
	// wedging the loop on a hung end().
	const order = []
	let built = 0
	let builtAtMs = 0
	const startedAtMs = Date.now()
	const makeSocket = (isFirst) => {
		const handlers = { close: new Set(), connection: new Set() }
		return {
			events: {
				on: (event, handler) => {
					handlers[event].add(handler)
					return () => handlers[event].delete(handler)
				}
			},
			connect: async () => {
				if (isFirst) {
					queueMicrotask(() => {
						for (const handler of [...handlers.close]) {
							handler({ code: 500, unexpected: true })
						}
					})
					return
				}

				throw new Error('replacement connect fails')
			},
			end: async () => {
				if (isFirst) {
					// Settles long after the 2x pending-end deadline.
					await sleep(300)
					order.push('end1-settled')
				}
			}
		}
	}
	const manager = createReconnectManager({
		connect: () => {
			built += 1
			if (built === 2) {
				builtAtMs = Date.now() - startedAtMs
				order.push('socket2-built')
			}

			return makeSocket(built === 1)
		},
		endTimeoutMs: 30,
		maxAttempts: 2,
		sleep: () => new Promise((resolve) => setImmediate(resolve))
	})
	try {
		await manager.start()
		await waitFor(() => order.includes('socket2-built'))
		assert.ok(builtAtMs >= 50, `the replacement waited out the pending-end bound before building (built at ${builtAtMs} ms)`)
		await waitFor(() => order.includes('end1-settled'))
		assert.deepEqual(order.slice(0, 2), ['socket2-built', 'end1-settled'], 'past the bound the replacement builds without wedging on the hung end')
	} finally {
		await manager.dispose()
	}
})

test('fix1619: an end settling inside its bound does not stall the loop', async () => {
	let built = 0
	const makeSocket = () => {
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
			end: async () => {
				await sleep(5)
			}
		}
	}
	const manager = createReconnectManager({
		connect: () => {
			built += 1
			return makeSocket()
		},
		endTimeoutMs: 5000,
		sleep: () => new Promise((resolve) => setImmediate(resolve))
	})
	try {
			await manager.start()
		await waitFor(() => built >= 3)
	} finally {
		await manager.dispose()
	}
})
