// fix332-fix1618 — batch 3.0.32 item 50 (HB-681 addendum 2,
// run-3073): a socket whose connect() settled after the
// connectTimeoutMs bound opened late and was never ended again
// — the timeout path's end had consumed endQuietly's
// once-guard, so the late-opened socket ran unowned beside its
// replacement. The late settlement now ends the socket again,
// past the once-guard.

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

test('fix1618: a connect that opens after its timeout is ended again', async () => {
	let firstEndCalls = 0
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
					// Opens well after the 40 ms connect bound.
					await sleep(150)
					return
				}

				throw new Error('replacement connect fails')
			},
			end: async () => {
				if (isFirst) {
					firstEndCalls += 1
				}
			}
		}
	}
	const manager = createReconnectManager({
		connect: () => {
			built += 1
			return makeSocket(built === 1)
		},
		connectTimeoutMs: 40,
		maxAttempts: 2,
		sleep: () => new Promise((resolve) => setImmediate(resolve))
	})
	try {
			await manager.start()
		await waitFor(() => built >= 2)
		assert.equal(firstEndCalls, 1, 'the timeout path ended the first socket once')
		await waitFor(() => firstEndCalls >= 2)
		assert.equal(firstEndCalls, 2, 'the late open is ended again instead of running unowned')
	} finally {
		await manager.dispose()
	}
})

test('fix1618: a connect that rejects late is not ended twice', async () => {
	let firstEndCalls = 0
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
					await sleep(120)
					throw new Error('late connect failure')
				}

				throw new Error('replacement connect fails')
			},
			end: async () => {
				if (isFirst) {
					firstEndCalls += 1
				}
			}
		}
	}
	const manager = createReconnectManager({
		connect: () => {
			built += 1
			return makeSocket(built === 1)
		},
		connectTimeoutMs: 40,
		maxAttempts: 2,
		sleep: () => new Promise((resolve) => setImmediate(resolve))
	})
	try {
			await manager.start()
		await waitFor(() => built >= 2)
		await sleep(200)
		assert.equal(firstEndCalls, 1, 'a late rejection opens nothing, so no second end')
	} finally {
		await manager.dispose()
	}
})
