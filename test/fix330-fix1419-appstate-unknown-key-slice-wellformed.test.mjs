// fix1419 (HB-1018 addendum 123): the three 512 key echoes
// on the appstate broadcast-list and label-schedule
// surfaces were raw slices — an astral character straddling
// the cap halved into a lone surrogate the KernelError
// sanitizer echoed as U+FFFD. All three caps now use the
// kernel well-formed renderer.

import assert from 'node:assert/strict'
import test from 'node:test'

import { encodeLabelScheduleAction, validateBroadcastListRecord } from '../dist/esm/services/appstate.js'

const ASTRAL = '\u{1F600}'
const STRADDLE = `${'k'.repeat(511)}${ASTRAL}tail`
const INSIDE = `${'k'.repeat(510)}${ASTRAL}tail`

const capture = (fn) => {
	try {
		fn()
	} catch (err) {
		return err
	}
	throw new Error('expected a throw')
}

const assertWellFormedCap = (err, label) => {
	assert.ok(!err.message.includes('�'), `${label}: no manufactured replacement artifact`)
	assert.ok(err.message.includes('k'.repeat(511)), `${label}: the capped key rides whole up to the boundary`)
	assert.ok(!err.message.includes(ASTRAL), `${label}: the straddling pair is dropped, not halved`)
}

test('fix1419: the broadcast-list key echo drops a straddling astral character whole', () => {
	assertWellFormedCap(capture(() => validateBroadcastListRecord({ id: 'list1', participants: ['628222@s.whatsapp.net'], [STRADDLE]: 1 })), 'broadcast list')
})

test('fix1419: the label-schedule key echoes drop a straddling astral character whole', () => {
	assertWellFormedCap(capture(() => encodeLabelScheduleAction({ [STRADDLE]: 1 })), 'label action')
	assertWellFormedCap(capture(() => encodeLabelScheduleAction({ windows: [{ [STRADDLE]: 1 }] })), 'label window')
})

test('fix1419 control: pairs fully inside the cap survive', () => {
	const err = capture(() => validateBroadcastListRecord({ id: 'list1', participants: ['628222@s.whatsapp.net'], [INSIDE]: 1 }))
	assert.ok(err.message.includes(ASTRAL), 'the whole pair survives inside the cap')
	const labelErr = capture(() => encodeLabelScheduleAction({ [INSIDE]: 1 }))
	assert.ok(labelErr.message.includes(ASTRAL), 'the whole pair survives inside the cap')
})
