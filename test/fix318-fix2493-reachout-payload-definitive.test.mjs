// fix2493 (HB-856 addendum 8): a lawful active
// reachout payload carrying a definitive refusal field
// still read as active with its expiry — the refusal
// never judged the payload it rode on. It now refuses
// reachout/invalid-payload; empty refusal fields stay
// lawful. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { parseReachoutTimelockPayload } from '../dist/esm/services/reachout.js'

const hasCode = (code) => (err) => err && err.code === code
const active = () => ({ is_active: true, time_enforcement_ends: '1700003600', enforcement_type: 'BIZ_QUALITY' })

test('fix2493 control: clean and empty-refusal active payloads read active', () => {
	for (const refusal of [{}, { error: '', errors: [], acknowledged: true }, { error: 0 }]) {
		const state = parseReachoutTimelockPayload({ ...active(), ...refusal }, 1700000000000)
		assert.equal(state.isActive, true)
		assert.equal(state.timeEnforcementEndsMs, 1700003600000)
		assert.equal(state.enforcementType, 'BIZ_QUALITY')
	}
	assert.deepEqual(parseReachoutTimelockPayload({ is_active: false }, 1700000000000), {
		isActive: false,
		enforcementType: 'DEFAULT'
	})
})

test('fix2493: a definitive payload refuses reachout/invalid-payload', () => {
	for (const refusal of [{ error: 'payload read failed' }, { acknowledged: false }, { errors: [{ message: 'payload read failed' }] }]) {
		assert.throws(() => parseReachoutTimelockPayload({ ...active(), ...refusal }, 1700000000000), hasCode('reachout/invalid-payload'))
		assert.throws(() => parseReachoutTimelockPayload({ ...refusal }, 1700000000000), hasCode('reachout/invalid-payload'))
	}
})

test('fix2493 contrast: a non-record payload keeps the invalid-payload verdict', () => {
	assert.throws(() => parseReachoutTimelockPayload('refused', 1700000000000), hasCode('reachout/invalid-payload'))
})
