// fix323-store-revoked-function-verdicts.test.mjs — Batch
// 3.0.23 regression tests (group F1, store/auth):
// - HB-1004 add. 215: `typeof === 'function'` verdicts
//   accepted revoked callable Proxies — typeof still answers
//   'function' while every call throws — so dead listeners
//   and hooks were registered as live. The verdicts at the
//   bus constructor/registration, the BoundedMap clock and
//   eviction hook, and the auth-state adapter eviction hook
//   now probe liveness (Object.getPrototypeOf) beside typeof
//   and refuse revoked callables with each site's structured
//   verdict; live Proxies wrapping functions still pass.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { BoundedMap, MemoryAuthKeyValueStore, makeAuthStateFromStore } from '../dist/esm/store/index.js'

const revokedFunction = () => {
	const { proxy, revoke } = Proxy.revocable(() => undefined, {})
	revoke()
	return proxy
}

const throwsWithCode = (fn, code) => {
	assert.throws(fn, (err) => {
		assert.ok(!(err instanceof TypeError), `expected a structured error, got raw TypeError: ${err.message}`)
		assert.equal(err.code, code)
		return true
	})
}

test('HB-1004 add.215: a revoked bus error hook refuses at construction', () => {
	throwsWithCode(() => new TypedBus(revokedFunction()), 'bus/invalid-argument')
})

test('HB-1004 add.215: a revoked bus handler refuses registration and is not counted live', () => {
	const bus = new TypedBus()
	throwsWithCode(() => bus.on('ev', revokedFunction()), 'bus/invalid-argument')
	assert.equal(bus.listenerCount('ev'), 0)
	throwsWithCode(() => bus.off('ev', revokedFunction()), 'bus/invalid-argument')
})

test('HB-1004 add.215: a live Proxy handler and hook still register and run', () => {
	const seen = []
	const handler = new Proxy(
		(payload) => {
			seen.push(payload)
		},
		{}
	)
	const bus = new TypedBus()
	bus.on('ev', handler)
	bus.emit('ev', 42)
	assert.deepEqual(seen, [42])
	assert.equal(bus.listenerCount('ev'), 1)
})

test('HB-1004 add.215: revoked BoundedMap clock and eviction hook refuse at construction', () => {
	throwsWithCode(() => new BoundedMap({ maxEntries: 2, now: revokedFunction() }), 'config/invalid-clock')
	throwsWithCode(() => new BoundedMap({ maxEntries: 2, onEvict: revokedFunction() }), 'config/invalid-eviction-hook')
})

test('HB-1004 add.215: a live Proxy BoundedMap eviction hook still receives notices', () => {
	const evicted = []
	const onEvict = new Proxy((key) => evicted.push(key), {})
	const map = new BoundedMap({ maxEntries: 1, onEvict })
	map.set('a', 1)
	map.set('b', 2)
	assert.deepEqual(evicted, ['a'])
})

test('HB-1004 add.215: a revoked adapter eviction hook refuses at construction', () => {
	throwsWithCode(
		() => makeAuthStateFromStore(new MemoryAuthKeyValueStore(), { onEvict: revokedFunction() }),
		'config/invalid-eviction-hook'
	)
})

test('HB-1004 add.215: non-function verdicts keep their structured refusals', () => {
	throwsWithCode(() => new TypedBus('hook'), 'bus/invalid-argument')
	const bus = new TypedBus()
	throwsWithCode(() => bus.on('ev', 42), 'bus/invalid-argument')
	throwsWithCode(() => new BoundedMap({ maxEntries: 2, onEvict: 'hook' }), 'config/invalid-eviction-hook')
	throwsWithCode(
		() => makeAuthStateFromStore(new MemoryAuthKeyValueStore(), { onEvict: null }),
		'config/invalid-eviction-hook'
	)
})
