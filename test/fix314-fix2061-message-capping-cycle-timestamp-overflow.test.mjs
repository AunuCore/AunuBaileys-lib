// fix2061 (HB-795 addendum 146): a maximal safe-integer cycle
// stamp surfaced multiplied by 1000 as an unsafe, out-of-Date
// millisecond value. Seconds outside the safe ×1000 domain are
// dropped like an unreadable value. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { parseMessageCappingPayload } from '../dist/esm/services/message-capping.js'

const MAX_SAFE_SECONDS = Math.floor(Number.MAX_SAFE_INTEGER / 1000)

test('fix2061: an overflowing cycle timestamp is dropped, number and string alike', () => {
	for (const cycle_timestamp of [Number.MAX_SAFE_INTEGER, String(Number.MAX_SAFE_INTEGER), MAX_SAFE_SECONDS + 1]) {
		const state = parseMessageCappingPayload({ total_quota: 10, used_quota: 3, capping_status: 'NONE', cycle_timestamp })
		assert.equal(state.cycleTimestampMs, undefined, String(cycle_timestamp))
	}
})

test('fix2061 control: ordinary and boundary stamps still surface safe', () => {
	const state = parseMessageCappingPayload({ total_quota: 10, used_quota: 3, capping_status: 'NONE', cycle_timestamp: 1_700_000_000 })
	assert.equal(state.cycleTimestampMs, 1_700_000_000_000)
	const boundary = parseMessageCappingPayload({ capping_status: 'NONE', cycle_timestamp: MAX_SAFE_SECONDS })
	assert.equal(boundary.cycleTimestampMs, MAX_SAFE_SECONDS * 1000)
	assert.equal(Number.isSafeInteger(boundary.cycleTimestampMs), true)
})
