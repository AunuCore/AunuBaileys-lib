// fix326-b7-label-schedule — batch 3.0.26 item 166
// (D-2945-A): SyncActionValue.labelScheduleAction =
// 105 allocated — field constant, validated
// encode/decode of the LabelScheduleAction inner
// bytes, and derivation from an applied action. The
// golden vector pins encode<->decode; trials fail
// without the allocation.

import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { SYNC_ACTION_FIELD, decodeLabelScheduleAction, encodeLabelScheduleAction, labelScheduleFromAction } from '../dist/esm/services/appstate.js'

const hasCode = (code) => (err) => err instanceof KernelError && err.code === code
const hex = (bytes) => Buffer.from(bytes).toString('hex')

const schedule = {
	notificationScheduleEnabled: true,
	windows: [{ days: [1, 2, 3], startMinutes: 540, endMinutes: 1020 }],
	muteOutside: true,
	hideOutside: false,
	unmutedUntilMs: 1700000000000
}

test('item 166: field 105 is allocated and the golden vector round-trips', () => {
	assert.equal(SYNC_ACTION_FIELD.labelSchedule, 105)
	const encoded = encodeLabelScheduleAction(schedule)
	// Golden: field1 bool true; field2 window{packed days 1,2,3; start 540; end 1020}; field3 true; field4 false; field5 varint.
	assert.equal(hex(encoded), '0801120b0a03010203109c0418fc07180120002880d095ffbc31')
	assert.deepEqual(decodeLabelScheduleAction(encoded), schedule)
})

test('item 166: an applied field-105 action derives its schedule', () => {
	const derived = labelScheduleFromAction({
		collection: 'regular',
		index: ['label_schedule', '7'],
		operation: 'SET',
		actionField: 105,
		timestampMs: 1,
		actionInner: encodeLabelScheduleAction(schedule)
	})
	assert.deepEqual(derived, { index: ['label_schedule', '7'], schedule })
	assert.equal(
		labelScheduleFromAction({ collection: 'regular', index: ['x'], operation: 'SET', actionField: 14, timestampMs: 1, actionInner: new Uint8Array(0) }),
		undefined
	)
})

test('item 166: malformed schedules refuse structured on both sides', () => {
	assert.throws(() => encodeLabelScheduleAction({ windows: [{ days: [9], startMinutes: 0, endMinutes: 1 }] }), hasCode('service/invalid-request'))
	assert.throws(() => encodeLabelScheduleAction({ muteOutside: 'yes' }), hasCode('service/invalid-request'))
	assert.throws(() => encodeLabelScheduleAction({ typo: true }), hasCode('service/invalid-request'))
	assert.throws(() => decodeLabelScheduleAction(new Uint8Array([0x38, 0x02])), hasCode('service/invalid-response'))
	assert.throws(() => decodeLabelScheduleAction(new Uint8Array([0x08, 0x02])), hasCode('service/invalid-response'))
})
