// fix2327 (HB-627 addendum 41): a lawful evicted-range array
// or entry carrying a definitive field was accepted as
// coherent by both eviction coherence helpers. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { senderEvictionCoherent, tombstoneEvictionCoherent } from '../dist/esm/signal/signal-store.js'

const withField = (value, field, fieldValue) => {
	value[field] = fieldValue
	return value
}

test('fix2327: senderEvictionCoherent answers false for a definitive array or entry', () => {
	assert.equal(senderEvictionCoherent(withField([{ from: 0, through: 2 }], 'error', 'store unavailable'), 2, undefined), false)
	assert.equal(
		senderEvictionCoherent([withField({ from: 0, through: 2 }, 'errors', [{ message: 'store unavailable' }])], 2, undefined),
		false
	)
	assert.equal(senderEvictionCoherent([withField({ from: 0, through: 2 }, 'acknowledged', false)], undefined, undefined), false)
})

test('fix2327: tombstoneEvictionCoherent answers false for a definitive array or entry', () => {
	assert.equal(tombstoneEvictionCoherent(withField([{ from: 0, through: 2 }], 'error', 'store unavailable'), 2, false), false)
	assert.equal(tombstoneEvictionCoherent([withField({ from: 0, through: 2 }, 'acknowledged', false)], 2, false), false)
	assert.equal(tombstoneEvictionCoherent(withField([{ from: 0, through: 2 }], 'errors', ['store unavailable']), 2, true), false)
})

test('fix2327 control: plain ranges still cohere', () => {
	assert.equal(senderEvictionCoherent([{ from: 0, through: 2 }], 2, undefined), true)
	assert.equal(tombstoneEvictionCoherent([{ from: 0, through: 2 }], 2, false), true)
	assert.equal(senderEvictionCoherent(undefined, undefined, undefined), true)
	assert.equal(tombstoneEvictionCoherent(undefined, 2, false), true)
})

test('fix2327 control: empty definitive fields stay lawful', () => {
	const ranges = withField([withField({ from: 0, through: 2 }, 'errors', [])], 'error', '')
	ranges[0].acknowledged = true
	assert.equal(senderEvictionCoherent(ranges, 2, undefined), true)
	assert.equal(tombstoneEvictionCoherent(ranges, 2, false), true)
})

test('fix2327 contrast: error-only ranges answer false, not a raw TypeError', () => {
	assert.equal(senderEvictionCoherent({ error: 'store unavailable' }, 2, undefined), false)
	assert.equal(tombstoneEvictionCoherent({ error: 'store unavailable' }, 2, false), false)
})
