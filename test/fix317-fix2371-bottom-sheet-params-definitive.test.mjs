// fix2371 (HB-1074 addendum 1): bottom_sheet material
// (params record, buttons array, button entry, build
// input, folded params) carrying the definitive failure
// fields was still accepted and serialized although the
// params read was stated failed. It now refuses
// bottom-sheet-invalid. Offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { buildBottomSheetParams, validateBottomSheetParams } from '../dist/esm/services/native-flow.js'

const withFields = (value, fields) => Object.assign(value, fields)
const params = () => ({
	list_title: 'L',
	button_title: 'L',
	in_thread_buttons_limit: 0,
	buttons: [{ divider_index: 0, display_text: 'A' }]
})
const buildInput = () => ({
	listTitle: 'L',
	buttonTitle: 'L',
	buttons: [{ params: { display_text: 'A' } }]
})

test('fix2371 control: lawful params validate and build', () => {
	assert.equal(validateBottomSheetParams(params()).list_title, 'L')
	assert.equal(buildBottomSheetParams(buildInput()).params.list_title, 'L')
	assert.equal(validateBottomSheetParams({ ...params(), error: '' }).list_title, 'L')
})

for (const [label, run] of [
	['params record with an error field', () => validateBottomSheetParams({ ...params(), error: 'read failed' })],
	['params record with acknowledged false', () => validateBottomSheetParams({ ...params(), acknowledged: false })],
	['buttons array with an error field', () => { const p = params(); p.buttons = withFields([...p.buttons], { error: 'read failed' }); return validateBottomSheetParams(p) }],
	['button entry with an error field', () => { const p = params(); p.buttons = [{ ...p.buttons[0], error: 'read failed' }]; return validateBottomSheetParams(p) }],
	['build input with an error field', () => buildBottomSheetParams({ ...buildInput(), error: 'read failed' })],
	['build buttons array with acknowledged false', () => { const p = buildInput(); p.buttons = withFields([...p.buttons], { acknowledged: false }); return buildBottomSheetParams(p) }],
	['build button entry with an error field', () => { const p = buildInput(); p.buttons = [{ ...p.buttons[0], error: 'read failed' }]; return buildBottomSheetParams(p) }],
	['build folded params with an error field', () => { const p = buildInput(); p.buttons = [{ params: { display_text: 'A', error: 'read failed' } }]; return buildBottomSheetParams(p) }],
	['build folded params with acknowledged false', () => { const p = buildInput(); p.buttons = [{ params: { display_text: 'A', acknowledged: false } }]; return buildBottomSheetParams(p) }]
]) {
	test(`fix2371: ${label} refuses bottom-sheet-invalid`, () => {
		assert.throws(run, (err) => err.code === 'content/bottom-sheet-invalid')
	})
}

test('fix2371 contrast: error-only params refuse bottom-sheet-invalid', () => {
	assert.throws(() => validateBottomSheetParams({ error: 'read failed' }), (err) => err.code === 'content/bottom-sheet-invalid')
})
