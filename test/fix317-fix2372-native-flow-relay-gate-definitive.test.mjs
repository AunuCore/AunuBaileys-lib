// fix2372 (HB-975 addendum 115): native-flow relay
// material (input, buttons array, button entry, button
// params, message params) carrying the definitive failure
// fields still passed the relay gate, with definitive
// params serialized into buttonParamsJson, although the
// material read was stated failed. It now refuses the
// native-flow-* verdict of its own path. Offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { checkNativeFlowButtons, prepareNativeFlowMessageForRelay } from '../dist/esm/services/native-flow.js'

const withFields = (value, fields) => Object.assign(value, fields)
const flow = () => ({
	buttons: [{ name: 'quick_reply', buttonParamsJson: '{"display_text":"A","id":"a1"}' }],
	messageParamsJson: '{}',
	messageVersion: 1
})

test('fix2372 control: a lawful flow passes the relay gate and the button check', () => {
	assert.equal(prepareNativeFlowMessageForRelay(flow()).buttons[0].name, 'quick_reply')
	assert.deepEqual(checkNativeFlowButtons([{ name: 'quick_reply' }]).names, ['quick_reply'])
	assert.equal(prepareNativeFlowMessageForRelay({ ...flow(), error: '' }).buttons[0].name, 'quick_reply')
})

for (const [label, run, code] of [
	['relay input with an error field', () => prepareNativeFlowMessageForRelay({ ...flow(), error: 'read failed' }), 'content/native-flow-not-found'],
	['relay input with acknowledged false', () => prepareNativeFlowMessageForRelay({ ...flow(), acknowledged: false }), 'content/native-flow-not-found'],
	['wrapped flow with an error field', () => prepareNativeFlowMessageForRelay({ content: { interactive: { ...flow(), error: 'read failed' } } }), 'content/native-flow-not-found'],
	['wrapper record with an error field', () => prepareNativeFlowMessageForRelay({ content: { interactive: flow() }, error: 'read failed' }), 'content/native-flow-not-found'],
	['buttons array with an error field', () => { const f = flow(); f.buttons = withFields([...f.buttons], { error: 'read failed' }); return prepareNativeFlowMessageForRelay(f) }, 'content/native-flow-buttons-empty'],
	['button entry with an error field', () => { const f = flow(); f.buttons = [{ ...f.buttons[0], error: 'read failed' }]; return prepareNativeFlowMessageForRelay(f) }, 'content/native-flow-invalid-button'],
	[
		'button params with an error field',
		() => { const f = flow(); f.buttons = [{ name: 'quick_reply', buttonParamsJson: { display_text: 'A', id: 'a1', error: 'read failed' } }]; return prepareNativeFlowMessageForRelay(f) },
		'content/native-flow-invalid-button-params'
	],
	[
		'button params with acknowledged false',
		() => { const f = flow(); f.buttons = [{ name: 'quick_reply', paramsJson: { display_text: 'A', id: 'a1', acknowledged: false } }]; return prepareNativeFlowMessageForRelay(f) },
		'content/native-flow-invalid-button-params'
	],
	['message params with an error field', () => { const f = flow(); f.messageParamsJson = { error: 'read failed' }; return prepareNativeFlowMessageForRelay(f) }, 'content/native-flow-invalid-message-params'],
	['check buttons array with an error field', () => checkNativeFlowButtons(withFields([{ name: 'quick_reply' }], { error: 'read failed' })), 'content/native-flow-invalid-button'],
	['check button entry with acknowledged false', () => checkNativeFlowButtons([{ name: 'quick_reply', acknowledged: false }]), 'content/native-flow-invalid-button']
]) {
	test(`fix2372: ${label} refuses ${code}`, () => {
		assert.throws(run, (err) => err.code === code)
	})
}

test('fix2372 contrast: an error-only relay input refuses native-flow-not-found', () => {
	assert.throws(() => prepareNativeFlowMessageForRelay({ error: 'read failed' }), (err) => err.code === 'content/native-flow-not-found')
})
