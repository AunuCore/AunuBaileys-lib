// fix323-appstate-timestamp-ceiling.test.mjs — batch
// 3.0.23 item 79 (HB-974 addendum 42): the app-state
// patch timestampMs guard accepted any non-negative safe
// integer — MAX_SAFE and one millisecond past year 2100
// built patches carrying a timestamp outside the
// epoch-millisecond domain every other boundary in the
// tree enforces. The year-2100 ceiling now binds.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { AppStatePatcher } from '../dist/esm/services/appstate.js'

const MAX_EPOCH_MS = 4_102_444_800_000

const testKeys = () => {
	const seed = (label) => new Uint8Array(createHash('sha256').update(label).digest())
	return {
		keyId: new Uint8Array([9]),
		indexKey: seed('index'),
		valueEncryptionKey: seed('enc'),
		valueMacKey: seed('vmac'),
		snapshotMacKey: seed('smac'),
		patchMacKey: seed('pmac')
	}
}

const patcher = () =>
	new AppStatePatcher({ query: async () => ({ tag: 'iq', attrs: { type: 'result' }, content: [] }) }, { keys: () => testKeys() })

const spec = (timestampMs) => ({
	collection: 'regular_low',
	index: ['favorites'],
	apiVersion: 5,
	operation: 'SET',
	actionField: 56,
	actionInner: new Uint8Array([1]),
	timestampMs
})

const hasCode = (code) => (err) => err instanceof KernelError && err.code === code

test('HB-974 add.42: timestamps past the epoch ceiling refuse structured', () => {
	const p = patcher()
	assert.throws(() => p.buildPatchNode(spec(MAX_EPOCH_MS + 1)), hasCode('service/invalid-request'))
	assert.throws(() => p.buildPatchNode(spec(Number.MAX_SAFE_INTEGER)), hasCode('service/invalid-request'))
})

test('HB-974 add.42 control: timestamps at and below the ceiling build', () => {
	const p = patcher()
	// The ceiling is inclusive: MAX_EPOCH_MS itself builds.
	assert.ok(p.buildPatchNode(spec(MAX_EPOCH_MS)))
	assert.ok(p.buildPatchNode(spec(Date.now())))
	// HB-974 addendum 61 (batch 3.0.26 item 79): the send
	// domain is the receive domain — the receive side refuses
	// a zero timestamp, so timestampMs 0 no longer builds;
	// 1 is the floor.
	assert.ok(p.buildPatchNode(spec(1)))
	assert.throws(() => p.buildPatchNode(spec(0)), hasCode('service/invalid-request'))
	assert.throws(() => p.buildPatchNode(spec(-1)), hasCode('service/invalid-request'))
})
