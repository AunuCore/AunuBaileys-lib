// fix325-a-kernel-guards.test.mjs — batch 3.0.25 group A items
// 27, 28, 29, 179 (HB-1004 addenda 279/280/281, HB-907
// addendum 2).
//
// Hostile host shapes at kernel boundaries: a throwing
// chargeAttempt getter, an array Proxy whose index trap throws
// inside the KernelError constructor, throwing anti-ban nested
// getters/iterators, and a pairing-window snapshot shape the
// stores refuse. Every case asserts the structured verdict,
// with a healthy control beside it.

import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError, SessionError } from '../dist/esm/kernel/errors.js'
import { PairingMachine } from '../dist/esm/kernel/session/index.js'
import { createReconnectManager } from '../dist/esm/services/reconnect-manager.js'

const revoked = (target) => {
	const { proxy, revoke } = Proxy.revocable(target, {})
	revoke()
	return proxy
}

const stubSocket = () => ({
	events: { on: () => () => {} },
	connect: async () => {},
	end: async () => {}
})

test('item 27 / HB-1004 add. 279: dispatch reads chargeAttempt behind a guard', () => {
	const machine = new PairingMachine()
	machine.dispatch('begin')
	machine.dispatch('transport-open')
	machine.dispatch('handshake-done')
	assert.equal(machine.state, 'awaiting-scan')

	const throwing = {}
	Object.defineProperty(throwing, 'chargeAttempt', {
		get() {
			throw new Error('getter boom')
		}
	})
	assert.throws(
		() => machine.dispatch('transport-lost', throwing),
		(err) => err instanceof KernelError && err.code === 'session/bad-dispatch-options'
	)
	assert.equal(machine.state, 'awaiting-scan', 'the refused dispatch moved nothing')
	assert.equal(machine.attempts, 0)

	assert.throws(
		() => machine.dispatch('transport-lost', revoked({})),
		(err) => err instanceof KernelError && err.code === 'session/bad-dispatch-options'
	)

	// Controls: chargeAttempt false spends nothing, the
	// default spends one.
	machine.dispatch('transport-lost', { chargeAttempt: false })
	assert.equal(machine.attempts, 0)
	machine.dispatch('retry')
	machine.dispatch('transport-open')
	machine.dispatch('handshake-done')
	machine.dispatch('transport-lost')
	assert.equal(machine.attempts, 1)
})

test('item 28 / HB-1004 add. 280: an array Proxy with a throwing index trap cannot break the KernelError constructor', () => {
	const hostile = new Proxy(['x'], {
		get(target, prop, receiver) {
			if (prop === '0') {
				throw new Error('index boom')
			}

			return Reflect.get(target, prop, receiver)
		}
	})
	const err = new SessionError('illegal-transition', 'probe', { event: hostile })
	assert.equal(err.code, 'session/illegal-transition')

	// Through dispatch: the structured verdict survives.
	const machine = new PairingMachine()
	assert.throws(
		() => machine.dispatch(hostile),
		(e) => e instanceof KernelError && e.code === 'session/illegal-transition'
	)

	// Control: a plain context still sanitizes lone surrogates.
	const plain = new SessionError('probe', 'probe', { list: ['\ud800'] })
	assert.equal(plain.context.list[0], '\ufffd')
})

test('item 29 / HB-1004 add. 281: anti-ban nested getters and iterators take the structured verdict', async () => {
	const connect = () => stubSocket()
	const throwingCodes = { connect, antiBan: {} }
	Object.defineProperty(throwingCodes.antiBan, 'codes', {
		get() {
			throw new Error('codes boom')
		}
	})
	assert.throws(
		() => createReconnectManager(throwingCodes),
		(err) => err instanceof KernelError && err.code === 'runtime/reconnect-invalid-options'
	)

	const throwingThreshold = { connect, antiBan: {} }
	Object.defineProperty(throwingThreshold.antiBan, 'threshold', {
		get() {
			throw new Error('threshold boom')
		}
	})
	assert.throws(
		() => createReconnectManager(throwingThreshold),
		(err) => err instanceof KernelError && err.code === 'runtime/reconnect-invalid-options'
	)

	const hostileCodes = new Proxy([503], {
		get(target, prop, receiver) {
			if (prop === Symbol.iterator) {
				return function* () {
					yield 503
					throw new Error('iterator boom')
				}
			}

			return Reflect.get(target, prop, receiver)
		}
	})
	assert.throws(
		() => createReconnectManager({ connect, antiBan: { codes: hostileCodes } }),
		(err) => err instanceof KernelError && err.code === 'runtime/reconnect-invalid-options'
	)

	// Controls: a healthy anti-ban record constructs, a bad
	// one still refuses structured.
	const manager = createReconnectManager({ connect, antiBan: { codes: [503], threshold: 2, windowMs: 1000, cooldownMs: 1000 } })
	await manager.dispose()
	assert.throws(
		() => createReconnectManager({ connect, antiBan: { codes: [] } }),
		(err) => err instanceof KernelError && err.code === 'runtime/reconnect-invalid-options'
	)
})

test('item 179 / HB-907 add. 2: restore normalizes a zero-count window with a start', () => {
	const machine = new PairingMachine()
	machine.restoreAttemptWindow({ attempts: 0, windowStartedAt: Date.now() - 1000 })
	assert.deepEqual(machine.snapshotAttemptWindow(), { attempts: 0, windowStartedAt: 0 })

	// Control: a positive count keeps its start.
	const other = new PairingMachine({ now: () => 1_700_000_100_000 })
	other.restoreAttemptWindow({ attempts: 2, windowStartedAt: 1_700_000_000_000 })
	assert.deepEqual(other.snapshotAttemptWindow(), { attempts: 2, windowStartedAt: 1_700_000_000_000 })
})
