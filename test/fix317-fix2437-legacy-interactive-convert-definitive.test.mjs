// fix2437 (HB-982 addendum 264): lawful legacy buttons/list
// content carrying definitive failure fields at its layers
// still converted identically to the control. It now
// refuses the verdict of its layer. Offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { convertLegacyInteractive } from '../dist/esm/services/native-flow.js'

const buttons = () => ({
	buttons: {
		contentText: 'Pilih jawaban',
		buttons: [{ buttonId: 'b1', displayText: 'Satu' }]
	}
})
const list = () => ({
	list: {
		title: 'Daftar Menu',
		buttonText: 'Buka',
		sections: [{ title: 'Utama', rows: [{ title: 'Nasi', rowId: 'r1' }] }]
	}
})
const withFields = (value, fields) => Object.assign(value, fields)
const LEGACY = 'content/legacy-interactive-invalid'

test('fix2437 control: lawful legacy content converts, non-legacy passes through', () => {
	assert.equal(convertLegacyInteractive(buttons()).interactive.bodyText, 'Pilih jawaban')
	assert.equal(convertLegacyInteractive(list()).interactive.headerTitle, 'Daftar Menu')
	const text = { text: 'halo' }
	assert.equal(convertLegacyInteractive(text), text)
})

for (const [label, make, code] of [
	['buttons content with an error field', () => ({ ...buttons(), error: 'read failed' }), 'content/invalid-content'],
	['buttons input with acknowledged false', () => { const c = buttons(); c.buttons = { ...c.buttons, acknowledged: false }; return c }, LEGACY],
	['buttons list with an error field', () => { const c = buttons(); c.buttons.buttons = withFields([...c.buttons.buttons], { error: 'read failed' }); return c }, LEGACY],
	['button entry with an error field', () => { const c = buttons(); c.buttons.buttons = [{ ...c.buttons.buttons[0], error: 'read failed' }]; return c }, LEGACY],
	['list content with an error field', () => ({ ...list(), error: 'read failed' }), 'content/invalid-content'],
	['list input with an error field', () => { const c = list(); c.list = { ...c.list, error: 'read failed' }; return c }, LEGACY],
	['sections list with an error field', () => { const c = list(); c.list.sections = withFields([...c.list.sections], { error: 'read failed' }); return c }, LEGACY],
	['section entry with acknowledged false', () => { const c = list(); c.list.sections = [{ ...c.list.sections[0], acknowledged: false }]; return c }, LEGACY],
	['rows list with an error field', () => { const c = list(); c.list.sections[0].rows = withFields([...c.list.sections[0].rows], { error: 'read failed' }); return c }, LEGACY],
	['row entry with an error field', () => { const c = list(); c.list.sections[0].rows = [{ ...c.list.sections[0].rows[0], error: 'read failed' }]; return c }, LEGACY]
]) {
	test(`fix2437: ${label} refuses ${code}`, () => {
		assert.throws(() => convertLegacyInteractive(make()), (err) => err.code === code)
	})
}

test('fix2437 contrast: error-only content refuses content/invalid-content', () => {
	assert.throws(() => convertLegacyInteractive({ error: 'read failed' }), (err) => err.code === 'content/invalid-content')
})
