// Fix-batch 3.0.6 regression tests — HB-798 (ReconnectManager bounds).
//
// HB-798: the manager awaited three injected promises with NO bound —
// `versionProvider()` and the factory `connect()` in attemptOnce, and
// `socket.end()` in endQuietly. A versionProvider or factory that
// never settles parked the retry loop forever: start() never settled
// (dispose() returned, but the loop stayed parked). A socket.end()
// that never settles made dispose() itself never return.
//
// The fix races each injected promise against a named, configurable
// bound (versionTimeoutMs / connectTimeoutMs / endTimeoutMs, in the
// manager's own options idiom): a bound that elapses is an ordinary
// failed attempt (or, for end(), a best-effort give-up) — never a raw
// error — and dispose() always returns.
//
// Fully offline: fake socket ports, never-settling promises, instant
// injected sleeps, and short configured bounds only.

import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { createReconnectManager } from '../dist/esm/services/reconnect-manager.js'

const isCode = (code) => (err) => err instanceof KernelError && err.code === code
const never = () => new Promise(() => {})
const instantSleep = async () => {}

/** Resolve to { settled, error? } — a promise that outlives the watchdog reports settled: false. */
const timed = async (promise, ms) => {
	let timer
	const watchdog = new Promise((resolve) => {
		timer = setTimeout(() => resolve('TIMEOUT'), ms)
	})
	const result = await Promise.race([
		promise.then(
			() => ({ settled: true }),
			(error) => ({ settled: true, error })
		),
		watchdog
	])
	clearTimeout(timer)
	return result === 'TIMEOUT' ? { settled: false } : result
}

const makeFakeSocket = (overrides = {}) => {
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
		},
		...overrides
	}
}

test('HB-798 B: a versionProvider that never settles no longer parks start()', async () => {
	const socket = makeFakeSocket()
	const connectInfos = []
	const manager = createReconnectManager({
		connect: async (info) => {
			connectInfos.push(info)
			return socket
		},
		versionProvider: never,
		versionTimeoutMs: 50,
		sleep: instantSleep,
		maxAttempts: 3
	})
	const started = await timed(manager.start(), 3000)
	assert.equal(started.settled, true, 'start() must settle once the version bound elapses')
	assert.equal(started.error, undefined)
	// The attempt proceeded without a version (the recorded fallback),
	// exactly like a version fetch that failed.
	assert.equal(manager.attempts, 1)
	assert.equal(connectInfos.length, 1)
	assert.equal(connectInfos[0].version, undefined)
	assert.equal(socket.connectCalls, 1)
	const disposed = await timed(manager.dispose(), 3000)
	assert.equal(disposed.settled, true)
	assert.equal(socket.endCalls, 1)
})

test('HB-798 B2: dispose() during a parked version await still lets start() settle at the bound', async () => {
	const manager = createReconnectManager({
		connect: async () => makeFakeSocket(),
		versionProvider: never,
		versionTimeoutMs: 200,
		sleep: instantSleep
	})
	const started = manager.start()
	await new Promise((resolve) => setTimeout(resolve, 30))
	const disposed = await timed(manager.dispose(), 3000)
	assert.equal(disposed.settled, true, 'dispose() must return while the attempt is parked')
	const settled = await timed(started, 3000)
	assert.equal(settled.settled, true, 'start() must settle once the version bound elapses, even after dispose()')
	assert.equal(manager.running, false)
})

test('HB-798 C: a factory connect that never settles fails its attempts and gives up', async () => {
	let giveUps = 0
	const manager = createReconnectManager({
		connect: never,
		connectTimeoutMs: 50,
		sleep: instantSleep,
		maxAttempts: 3,
		onGiveUp: () => {
			giveUps += 1
		}
	})
	const started = await timed(manager.start(), 5000)
	assert.equal(started.settled, true, 'start() must settle once the bounded attempts are spent')
	assert.equal(started.error, undefined)
	assert.equal(manager.attempts, 3)
	assert.equal(manager.running, false)
	assert.equal(giveUps, 1)
	const disposed = await timed(manager.dispose(), 3000)
	assert.equal(disposed.settled, true)
})

test('HB-798 D: a socket.end() that never settles can no longer park dispose()', async () => {
	const socket = makeFakeSocket({
		async end() {
			socket.endCalls += 1
			return never()
		}
	})
	const manager = createReconnectManager({
		connect: async () => socket,
		endTimeoutMs: 50,
		sleep: instantSleep
	})
	const started = await timed(manager.start(), 3000)
	assert.equal(started.settled, true)
	assert.equal(socket.endCalls, 0)
	const disposed = await timed(manager.dispose(), 3000)
	assert.equal(disposed.settled, true, 'dispose() must give up on a never-settling end() at the bound')
	assert.equal(socket.endCalls, 1, 'end() is still attempted exactly once')
	const again = await timed(manager.dispose(), 3000)
	assert.equal(again.settled, true, 'dispose() stays a clean no-op afterwards')
	assert.equal(socket.endCalls, 1)
})

test('HB-798 control: a slow-but-settling versionProvider inside the bound still supplies the version', async () => {
	const socket = makeFakeSocket()
	const connectInfos = []
	const manager = createReconnectManager({
		connect: async (info) => {
			connectInfos.push(info)
			return socket
		},
		versionProvider: async () => {
			await new Promise((resolve) => setTimeout(resolve, 20))
			return [2, 3000, 123]
		},
		versionTimeoutMs: 1000,
		sleep: instantSleep
	})
	await manager.start()
	assert.deepEqual(connectInfos[0].version, [2, 3000, 123])
	await manager.dispose()
	assert.equal(socket.endCalls, 1)
})

test('HB-798 control: a rejecting versionProvider still degrades to a versionless attempt', async () => {
	const socket = makeFakeSocket()
	const connectInfos = []
	const manager = createReconnectManager({
		connect: async (info) => {
			connectInfos.push(info)
			return socket
		},
		versionProvider: async () => {
			throw new Error('version fetch boom')
		},
		versionTimeoutMs: 1000,
		sleep: instantSleep
	})
	await manager.start()
	assert.equal(connectInfos[0].version, undefined)
	await manager.dispose()
})

test('HB-798 control: dispose() still awaits an end() that settles inside the bound', async () => {
	let endSettled = false
	const socket = makeFakeSocket({
		async end() {
			socket.endCalls += 1
			await new Promise((resolve) => setTimeout(resolve, 20))
			endSettled = true
		}
	})
	const manager = createReconnectManager({
		connect: async () => socket,
		endTimeoutMs: 1000,
		sleep: instantSleep
	})
	await manager.start()
	await manager.dispose()
	assert.equal(endSettled, true, 'dispose() must keep awaiting a well-behaved end()')
	assert.equal(socket.endCalls, 1)
})

test('HB-798: invalid bound options fail construction with the structured options error', () => {
	const base = { connect: async () => makeFakeSocket() }
	for (const bad of [
		{ versionTimeoutMs: 0 },
		{ versionTimeoutMs: Number.NaN },
		{ connectTimeoutMs: -5 },
		{ connectTimeoutMs: 'fast' },
		{ endTimeoutMs: Number.POSITIVE_INFINITY }
	]) {
		assert.throws(() => createReconnectManager({ ...base, ...bad }), isCode('runtime/reconnect-invalid-options'), `options ${JSON.stringify(bad)} must fail structured`)
	}
})
