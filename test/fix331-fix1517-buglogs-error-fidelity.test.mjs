// fix1517 — HB-1004 addendum 356: createBugLogs broke
// its observe-only contract — a throwing sink or clock
// replaced the observed error, a flip-flopping error
// code getter landed a non-string statusCode, and a
// non-object target crashed raw. Recording now never
// throws, error fields are read once and kept in
// domain, and a bad target refuses invalid-target.

import assert from 'node:assert/strict'
import test from 'node:test'

import { createBugLogs } from '../dist/esm/diagnostics/bug-logs.js'

test('control: observed error passes through and records', () => {
	const orig = new Error('orig')
	const logs = createBugLogs(
		{
			boom() {
				throw orig
			}
		},
		{ now: () => 1000, sink: () => {} }
	)
	assert.throws(() => logs.target.boom(), (err) => err === orig)
	assert.equal(logs.recent().length, 1)
})

test('throwing sink never replaces the observed error (sync)', () => {
	const orig = new Error('orig')
	const sinkErr = new Error('sink boom')
	const logs = createBugLogs(
		{
			boom() {
				throw orig
			}
		},
		{
			now: () => 1000,
			sink: () => {
				throw sinkErr
			}
		}
	)
	assert.throws(() => logs.target.boom(), (err) => err === orig)
	assert.equal(logs.recent().length, 1)
})

test('throwing sink never replaces the observed error (async)', async () => {
	const orig = new Error('orig')
	const sinkErr = new Error('sink boom')
	const logs = createBugLogs(
		{
			async boom() {
				throw orig
			}
		},
		{
			now: () => 1000,
			sink: () => {
				throw sinkErr
			}
		}
	)
	await assert.rejects(() => logs.target.boom(), (err) => err === orig)
})

test('throwing clock never replaces the observed error', () => {
	const orig = new Error('orig')
	const clockErr = new Error('clock boom')
	const logs = createBugLogs(
		{
			boom() {
				throw orig
			}
		},
		{
			now: () => {
				throw clockErr
			},
			sink: () => {}
		}
	)
	assert.throws(() => logs.target.boom(), (err) => err === orig)
	assert.equal(logs.recent().length, 1)
})

test('flip-flopping code getter keeps statusCode in domain', () => {
	let reads = 0
	const flipErr = new Error('flip')
	Object.defineProperty(flipErr, 'code', {
		enumerable: true,
		get() {
			reads += 1
			return reads <= 1 ? 'E_FIRST' : { evil: true }
		}
	})
	const logs = createBugLogs(
		{
			boom() {
				throw flipErr
			}
		},
		{ now: () => 1000, sink: () => {} }
	)
	assert.throws(() => logs.target.boom(), (err) => err === flipErr)
	const [entry] = logs.recent()
	assert.equal(typeof entry.statusCode === 'string' || typeof entry.statusCode === 'number', true)
})

test('non-object target refuses invalid-target', () => {
	assert.throws(() => createBugLogs(null), (err) => err?.code === 'config/invalid-target')
	assert.throws(() => createBugLogs(42), (err) => err?.code === 'config/invalid-target')
})

test('non-function sink refuses invalid-options', () => {
	assert.throws(() => createBugLogs({}, { sink: 'sink-please' }), (err) => err?.code === 'config/invalid-options')
})
