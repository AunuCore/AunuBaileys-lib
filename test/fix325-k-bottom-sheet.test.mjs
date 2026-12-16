// fix325-k-bottom-sheet.test.mjs — Batch 3.0.25 group K,
// item 125 (HB-1074): the typed bottom_sheet builder for
// native-flow messageParamsJson — list_title/button_title/
// in_thread_buttons_limit plus one divider index per
// folded button, validated on both the build path and the
// relay path (prepareNativeFlowMessageForRelay). Fully
// offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { buildBottomSheetFlow, buildBottomSheetParams, prepareNativeFlowMessageForRelay, validateBottomSheetParams } from '../dist/esm/services/native-flow.js'

const INPUT = {
	listTitle: 'Pilih menu',
	buttonTitle: 'Lihat semua',
	inThreadButtonsLimit: 1,
	buttons: [{ params: { id: 'a', text: 'Satu' } }, { params: { id: 'b', text: 'Dua' } }, { params: { id: 'c', text: 'Tiga' }, dividerIndex: 5 }]
}

test('the builder emits the recorded bottom_sheet keys with per-button divider indexes', () => {
	const built = buildBottomSheetParams(INPUT)
	assert.deepEqual(JSON.parse(built.messageParamsJson), {
		bottom_sheet: {
			list_title: 'Pilih menu',
			button_title: 'Lihat semua',
			in_thread_buttons_limit: 1,
			buttons: [
				{ id: 'a', text: 'Satu', divider_index: 0 },
				{ id: 'b', text: 'Dua', divider_index: 1 },
				{ id: 'c', text: 'Tiga', divider_index: 5 }
			]
		}
	})
	assert.deepEqual(built.params, JSON.parse(built.messageParamsJson).bottom_sheet)
})

test('the in-thread limit defaults to folding everything', () => {
	const built = buildBottomSheetParams({ listTitle: 'L', buttonTitle: 'B', buttons: [{ params: { id: 'a' } }] })
	assert.equal(built.params.in_thread_buttons_limit, 0)
})

test('the flow builder folds every button into one opener', () => {
	const flow = buildBottomSheetFlow({ ...INPUT, openerButtonName: 'bottom_sheet' })
	assert.deepEqual(flow.buttons, [{ name: 'bottom_sheet', buttonParamsJson: '{}', params: {} }])
	assert.equal(flow.params.buttons.length, 3)
})

test('the builder refuses malformed input structured', () => {
	const bad = [
		{ ...INPUT, listTitle: '' },
		{ ...INPUT, buttonTitle: ' ' },
		{ ...INPUT, buttons: [] },
		{ ...INPUT, buttons: [{ params: 'nope' }] },
		{ ...INPUT, buttons: [{ params: {}, dividerIndex: -1 }] },
		{ ...INPUT, buttons: [{ params: {}, dividerIndex: 1.5 }] },
		{ ...INPUT, inThreadButtonsLimit: 4 },
		{ ...INPUT, inThreadButtonsLimit: -1 },
		{ ...INPUT, buttons: [{ params: {}, dividerIndex: 2 }, { params: {}, dividerIndex: 2 }] }
	]
	for (const input of bad) {
		assert.throws(() => buildBottomSheetParams(input), (error) => error.code === 'content/bottom-sheet-invalid')
	}

	assert.throws(() => buildBottomSheetFlow({ ...INPUT, openerButtonName: 'bad name' }), (error) => error.code === 'content/bottom-sheet-invalid')
})

test('validateBottomSheetParams accepts the built params and refuses broken ones', () => {
	const built = buildBottomSheetParams(INPUT)
	assert.deepEqual(validateBottomSheetParams(built.params), built.params)
	assert.throws(() => validateBottomSheetParams({ ...built.params, list_title: '' }), (e) => e.code === 'content/bottom-sheet-invalid')
	assert.throws(() => validateBottomSheetParams({ ...built.params, buttons: [{ id: 'a' }] }), (e) => e.code === 'content/bottom-sheet-invalid')
	assert.throws(() => validateBottomSheetParams({ ...built.params, in_thread_buttons_limit: 99 }), (e) => e.code === 'content/bottom-sheet-invalid')
})

test('the relay validator surfaces a sound bottom_sheet', () => {
	const built = buildBottomSheetParams(INPUT)
	const validated = prepareNativeFlowMessageForRelay({
		nativeFlowMessage: {
			buttons: [{ name: 'bottom_sheet', buttonParamsJson: '{}' }],
			messageParamsJson: built.messageParamsJson,
			messageVersion: 1
		}
	})
	assert.deepEqual(validated.bottomSheet, built.params)
})

test('the relay validator refuses a malformed bottom_sheet instead of relaying free-form JSON', () => {
	assert.throws(
		() =>
			prepareNativeFlowMessageForRelay({
				nativeFlowMessage: {
					buttons: [{ name: 'bottom_sheet', buttonParamsJson: '{}' }],
					messageParamsJson: JSON.stringify({ bottom_sheet: { list_title: 'L', button_title: 'B', in_thread_buttons_limit: 0, buttons: [{ id: 'a' }] } }),
					messageVersion: 1
				}
			}),
		(error) => error.code === 'content/bottom-sheet-invalid'
	)
})

test('control: a flow without bottom_sheet still validates with no bottomSheet facet', () => {
	const validated = prepareNativeFlowMessageForRelay({
		nativeFlowMessage: {
			buttons: [{ name: 'quick_reply', buttonParamsJson: '{"id":"a"}' }],
			messageParamsJson: '{}',
			messageVersion: 1
		}
	})
	assert.equal(validated.bottomSheet, undefined)
})
