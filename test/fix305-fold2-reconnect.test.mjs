// FIX 3.0.5 fold-2 regression tests — ReconnectManager.
//
// HB-791: a factory `connect` that resolves to an INVALID socket
// (null / `{}` without events / undefined) used to be stored
// unvalidated; `socket.events.on(...)` then threw a raw TypeError
// that the runLoop catch-all swallowed — the retry loop died
// silently (running stayed true, onGiveUp never called). Worse,
// dispose() passed a stored null into the ended-socket WeakSet and
// threw `Invalid value used in weak set`. The fix shape-validates
// the factory result and treats an invalid one as a failed attempt
// (the loop retries, then gives up via onGiveUp), and endQuietly
// refuses non-objects so dispose() stays a clean no-op.
//
// HB-676 add. 6: an injected `sleep` was never validated. A
// non-function sleep now fails construction with the structured
// `runtime/reconnect-invalid-options` (the add. 2 pattern); a sleep
// that throws/rejects or returns a non-thenable at runtime routes
// the loop to onGiveUp instead of dying silently or collapsing the
// backoff to 0 ms (hot loop).
//
// Fully offline: fake socket ports and scripted sleeps only.

import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { createReconnectManager } from '../dist/esm/services/reconnect-manager.js'

const isCode = (code) => (err) => err instanceof KernelError && err.code === code
const flush = () => new Promise((resolve) => setImmediate(resolve))

const makeFakeSocket = () => {
	const handlers = new Map()
	return {
		handlers,
		connectCalls: 0,
		endCalls: 0,
		events: {
			on(event, handler) {
				handlers.set(event, handler)
				return () => {
					if (handlers.get(event) === handler) {
						handlers.delete(event)
					}
				}
			}
		},
		async connect() {
			this.connectCalls += 1
		},
		async end() {
			this.endCalls += 1
		},
		emitClose(info) {
			handlers.get('close')?.(info)
		}
	}
}

const makeFailingSocket = () => {
	const socket = makeFakeSocket()
	socket.connect = async () => {
		socket.connectCalls += 1
		throw new Error('connect failed')
	}
	return socket
}

// ---------------------------------------------------------------- HB-791

for (const [label, bad] of [
	['null', null],
	['{} without events', {}],
	['undefined', undefined]
]) {
	test(`HB-791: factory returning ${label} is a failed attempt — loop retries and gives up, never dies silently`, async () => {
		const giveUps = []
		const manager = createReconnectManager({
			connect: () => bad,
			maxAttempts: 3,
			onGiveUp: (code) => giveUps.push(code),
			sleep: async () => {}
		})
		await manager.start()
		assert.equal(manager.attempts, 3)
		assert.equal(giveUps.length, 1)
		assert.equal(manager.running, false)
		await assert.doesNotReject(() => manager.dispose())
	})
}

test('HB-791: an invalid factory result followed by a valid socket recovers on the next attempt', async () => {
	const sockets = []
	let calls = 0
	const manager = createReconnectManager({
		connect: () => {
			calls += 1
			if (calls === 1) {
				return null
			}

			const socket = makeFakeSocket()
			sockets.push(socket)
			return socket
		},
		sleep: async () => {}
	})
	await manager.start()
	assert.equal(manager.attempts, 2)
	assert.equal(sockets.length, 1)
	assert.equal(sockets[0].connectCalls, 1)
	assert.equal(manager.running, true)
	await manager.dispose()
	assert.equal(sockets[0].endCalls, 1)
})

test('HB-791: dispose() while parked in backoff after an invalid factory result never throws', async () => {
	let releaseSleep
	const manager = createReconnectManager({
		connect: () => null,
		maxAttempts: 5,
		sleep: () =>
			new Promise((resolve) => {
				releaseSleep = resolve
			})
	})
	const started = manager.start()
	await flush()
	await flush()
	await flush()
	// The loop is parked in the injected sleep between attempts.
	assert.equal(manager.attempts, 1)
	assert.equal(manager.running, true)
	await assert.doesNotReject(() => manager.dispose())
	releaseSleep?.()
	await started
	assert.equal(manager.running, false)
})

// ------------------------------------------------------- HB-676 addendum 6

test('HB-676 add.6: a non-function sleep is refused at construction with a structured error', () => {
	assert.throws(
		() =>
			createReconnectManager({
				connect: () => makeFakeSocket(),
				sleep: 42
			}),
		isCode('runtime/reconnect-invalid-options')
	)
})

test('HB-676 add.6: a sleep that throws at backoff routes the loop to onGiveUp instead of dying silently', async () => {
	const giveUps = []
	const manager = createReconnectManager({
		connect: () => makeFailingSocket(),
		maxAttempts: 5,
		onGiveUp: (code) => giveUps.push(code),
		sleep: async () => {
			throw new Error('injected sleep boom')
		}
	})
	await manager.start()
	assert.equal(manager.attempts, 1)
	assert.equal(giveUps.length, 1)
	assert.equal(manager.running, false)
	await assert.doesNotReject(() => manager.dispose())
})

test('HB-676 add.6: a sleep that rejects at backoff routes the loop to onGiveUp instead of dying silently', async () => {
	const giveUps = []
	const manager = createReconnectManager({
		connect: () => makeFailingSocket(),
		maxAttempts: 5,
		onGiveUp: (code) => giveUps.push(code),
		sleep: () => Promise.reject(new Error('injected sleep rejected'))
	})
	await manager.start()
	assert.equal(manager.attempts, 1)
	assert.equal(giveUps.length, 1)
	assert.equal(manager.running, false)
	await assert.doesNotReject(() => manager.dispose())
})

test('HB-676 add.6: a sleep returning a non-promise does not collapse the backoff into a hot loop', async () => {
	const giveUps = []
	const manager = createReconnectManager({
		connect: () => makeFailingSocket(),
		maxAttempts: 3,
		onGiveUp: (code) => giveUps.push(code),
		// Returns undefined: `await` would pass instantly, so without
		// the fix all 3 attempts burn in ~0 ms; with the fix the first
		// broken wait gives up after exactly 1 attempt.
		sleep: () => undefined
	})
	await manager.start()
	assert.equal(manager.attempts, 1)
	assert.equal(giveUps.length, 1)
	assert.equal(manager.running, false)
	await assert.doesNotReject(() => manager.dispose())
})

test('HB-676 add.6: control — a healthy sleep still enforces the recorded backoff and budget', async () => {
	const delays = []
	const giveUps = []
	const manager = createReconnectManager({
		connect: () => makeFailingSocket(),
		maxAttempts: 3,
		onGiveUp: (code) => giveUps.push(code),
		sleep: async (ms) => {
			delays.push(ms)
		}
	})
	await manager.start()
	assert.equal(manager.attempts, 3)
	assert.deepEqual(delays, [1000, 2000])
	assert.equal(giveUps.length, 1)
	assert.equal(manager.running, false)
	await manager.dispose()
})
