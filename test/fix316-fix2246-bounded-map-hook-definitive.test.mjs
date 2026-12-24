// fix2246 (HB-974 addendum 89): a lawful BoundedMap clock
// or eviction hook carrying a definitive refusal field was
// accepted and used, though the function declared itself
// failed. Each function is now judged in the constructor
// with the same config/invalid-clock or
// config/invalid-eviction-hook verdict a non-function
// already took. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { BoundedMap } from '../dist/esm/store/bounded-map.js'

test('fix2246 control: lawful clock and hook with empty error spellings still run', () => {
	let tick = 0
	const now = () => {
		tick += 1000
		return tick
	}
	now.error = ''
	now.acknowledged = true
	const evicted = []
	const onEvict = (key) => evicted.push(key)
	onEvict.error = 0
	const map = new BoundedMap({ maxEntries: 1, ttlMs: 100000, now, onEvict })
	map.set('a', 1)
	map.set('b', 2)
	assert.deepEqual(evicted, ['a'])
	assert.equal(map.get('b'), 2)
})

test('fix2246: a definitive field on the clock refuses invalid-clock', () => {
	for (const extra of [{ error: 'clock refused' }, { acknowledged: false }]) {
		const now = Object.assign(() => 0, extra)
		assert.throws(
			() => new BoundedMap({ maxEntries: 2, ttlMs: 1000, now }),
			(err) => err && err.code === 'config/invalid-clock'
		)
	}
})

test('fix2246: a definitive field on the eviction hook refuses invalid-eviction-hook', () => {
	for (const extra of [{ error: 'hook refused' }, { acknowledged: false }]) {
		const onEvict = Object.assign(() => {}, extra)
		assert.throws(
			() => new BoundedMap({ maxEntries: 2, onEvict }),
			(err) => err && err.code === 'config/invalid-eviction-hook'
		)
	}
})

test('fix2246 contrast: error-only options already refused invalid-options', () => {
	assert.throws(
		() => new BoundedMap({ error: 'options refused' }),
		(err) => err && err.code === 'config/invalid-options'
	)
	assert.throws(
		() => new BoundedMap({ maxEntries: 2, now: { error: 'clock refused' } }),
		(err) => err && err.code === 'config/invalid-clock'
	)
})

test('fix2246: a throwing error getter on the hook refuses instead of escaping raw', () => {
	const onEvict = () => {}
	Object.defineProperty(onEvict, 'error', {
		get() {
			throw new Error('getter boom')
		}
	})
	assert.throws(
		() => new BoundedMap({ maxEntries: 2, onEvict }),
		(err) => err && err.code === 'config/invalid-eviction-hook'
	)
})
