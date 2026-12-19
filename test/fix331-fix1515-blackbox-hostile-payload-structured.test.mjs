// fix1515 — HB-1050 addendum 10: hostile payloads and
// options escaped BlackBoxRecorder as raw errors (a
// revoked proxy payload, a throwing stanza content
// getter, a revoked clock function, a flip-flopping
// options getter, a limit whose toString throws).
// Unreadable payloads now record as '$payload' /
// 'unreadable', stanza reads refuse bad-stanza, and
// constructor option reads refuse invalid-options.

import assert from 'node:assert/strict'
import test from 'node:test'

import { BlackBoxRecorder } from '../dist/esm/diagnostics/blackbox.js'

test('revoked proxy payload records unreadable instead of throwing', () => {
	const rec = new BlackBoxRecorder({ now: () => 1000 })
	const { proxy, revoke } = Proxy.revocable({ x: 1 }, {})
	revoke()
	const entry = rec.record('generic', 'revoked', proxy)
	assert.deepEqual(entry.shape, { $payload: 'unreadable' })
})

test('throwing payload getter records unreadable instead of throwing', () => {
	const rec = new BlackBoxRecorder({ now: () => 1000 })
	const evil = {}
	Object.defineProperty(evil, 'boom', {
		enumerable: true,
		get() {
			throw new Error('getter boom')
		}
	})
	const entry = rec.record('generic', 'getter', evil)
	assert.deepEqual(entry.shape, { $payload: 'unreadable' })
})

test('throwing stanza content getter refuses bad-stanza', () => {
	const rec = new BlackBoxRecorder({ now: () => 1000 })
	const evilNode = { tag: 'message' }
	Object.defineProperty(evilNode, 'content', {
		enumerable: true,
		get() {
			throw new Error('content getter boom')
		}
	})
	assert.throws(() => rec.recordStanza(evilNode), (err) => err?.code === 'diagnostics/bad-stanza')
})

test('revoked clock function refuses clock-failed at record', () => {
	const { proxy: fnProxy, revoke: revokeFn } = Proxy.revocable(() => 1000, {})
	revokeFn()
	const rec = new BlackBoxRecorder({ now: fnProxy })
	assert.throws(() => rec.record('generic', 'x', { a: 1 }), (err) => err?.code === 'diagnostics/clock-failed')
})

test('flip-flopping now getter is read once at construction', () => {
	let reads = 0
	const flipOpts = {}
	Object.defineProperty(flipOpts, 'now', {
		enumerable: true,
		get() {
			reads += 1
			return reads <= 1 ? () => 1000 : 42
		}
	})
	const rec = new BlackBoxRecorder(flipOpts)
	const entry = rec.record('generic', 'x', { a: 1 })
	assert.equal(entry.timestamp, 1000)
})

test('limit with throwing toString refuses invalid-options', () => {
	const evilLimit = {
		toString() {
			throw new Error('limit boom')
		}
	}
	assert.throws(() => new BlackBoxRecorder({ maxEntries: evilLimit }), (err) => err?.code === 'config/invalid-max-entries')
})

test('control: sensitive fields still redact', () => {
	const rec = new BlackBoxRecorder({ now: () => 1000 })
	const entry = rec.record('generic', 'ctl', { secretKey: 'shh', plain: 1 })
	assert.equal(entry.redactedFields.includes('secretKey'), true)
})
