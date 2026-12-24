// fix2094 (HB-729 addendum 60): a fractional or oversized
// anti-delete option escaped as the generic config verdict
// from the store constructor instead of this class's own
// invalid-options refusal. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { AntiDeleteWatcher } from '../dist/esm/services/anti-delete.js'

const makeWatcher = (options) => new AntiDeleteWatcher({ onContent: undefined }, () => {}, options)

test('fix2094 control: in-range options construct', () => {
	for (const options of [{ maxMessages: 2 }, { maxMessages: 1_000_000 }, { ttlMs: 365 * 24 * 60 * 60 * 1000 }, {}]) {
		const watcher = makeWatcher(options)
		watcher.stop()
	}
})

for (const [label, options] of [
	['fractional maxMessages', { maxMessages: 0.5 }],
	['fractional maxMessages above one', { maxMessages: 2.5 }],
	['oversized maxMessages', { maxMessages: 2_000_000 }],
	['fractional ttlMs', { ttlMs: 0.5 }],
	['oversized ttlMs', { ttlMs: 400 * 24 * 60 * 60 * 1000 }]
]) {
	test(`fix2094: ${label} refuses anti-delete-invalid-options`, () => {
		assert.throws(
			() => makeWatcher(options),
			(err) => err.code === 'runtime/anti-delete-invalid-options'
		)
	})
}
