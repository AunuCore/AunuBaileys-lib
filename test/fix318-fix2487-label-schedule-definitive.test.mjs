// fix2487 (HB-1035 addendum 66): lawful label-schedule
// sync-action bytes / windows / days arrays carrying a
// definitive refusal field still decoded/encoded into a
// schedule. They now take the invalid-response /
// invalid-request verdicts of their surfaces; empty
// refusal fields stay lawful. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { decodeLabelScheduleAction, encodeLabelScheduleAction } from '../dist/esm/services/appstate.js'

const hasCode = (code) => (err) => err && err.code === code
const action = () => ({ windows: [{ days: [1, 2], startMinutes: 60, endMinutes: 120 }] })
const withFields = (value, refusal) => Object.assign(value, refusal)

test('fix2487 control: clean and empty-refusal bytes/windows/days round-trip', () => {
	for (const refusal of [{}, { error: '', errors: [], acknowledged: true }, { error: 0 }]) {
		const encoded = encodeLabelScheduleAction({
			windows: withFields([{ days: withFields([1, 2], refusal), startMinutes: 60, endMinutes: 120 }], refusal)
		})
		assert.deepEqual(decodeLabelScheduleAction(withFields(encoded, refusal)), action())
	}
})

test('fix2487: definitive schedule bytes refuse service/invalid-response', () => {
	const encoded = encodeLabelScheduleAction(action())
	for (const refusal of [{ error: 'sync read failed' }, { acknowledged: false }, { errors: [{ message: 'sync read failed' }] }]) {
		assert.throws(() => decodeLabelScheduleAction(withFields(new Uint8Array(encoded), refusal)), hasCode('service/invalid-response'))
	}
})

test('fix2487: definitive windows/days arrays refuse service/invalid-request', () => {
	for (const refusal of [{ error: 'schedule read failed' }, { acknowledged: false }, { errors: [{ message: 'schedule read failed' }] }]) {
		assert.throws(
			() => encodeLabelScheduleAction({ windows: withFields(action().windows, refusal) }),
			hasCode('service/invalid-request')
		)
		assert.throws(
			() => encodeLabelScheduleAction({ windows: [{ days: withFields([1, 2], refusal), startMinutes: 60, endMinutes: 120 }] }),
			hasCode('service/invalid-request')
		)
	}
})

test('fix2487 contrast: error-only schedule bytes keep the invalid-response verdict', () => {
	assert.throws(() => decodeLabelScheduleAction({ error: 'sync read failed' }), hasCode('service/invalid-response'))
})
