// fix2369 (HB-1066 addendum 2): rich material (primitive
// list, primitive record, edit key, edit bytes) carrying
// the definitive failure fields was still compiled/built/
// parsed although the material read was stated failed. It
// now refuses the rich verdict of its own path. Offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { buildRichEdit, compileRichMessage, parseRichEdit } from '../dist/esm/services/rich-message.js'

const withFields = (value, fields) => Object.assign(value, fields)
const KEY = { chat: '628222@s.whatsapp.net', id: 'M1' }
const primitives = () => [{ kind: 'text', text: 'hello' }]

test('fix2369 control: lawful material compiles, builds and parses', () => {
	assert.equal(compileRichMessage(primitives()).content.aiRichResponse.text, 'hello')
	const edit = buildRichEdit(KEY, primitives())
	assert.equal(parseRichEdit(edit.protoBytes).key.id, 'M1')
	// Empty refusal spellings state nothing in this domain.
	assert.equal(compileRichMessage(withFields(primitives(), { error: '', errors: [] })).content.aiRichResponse.text, 'hello')
})

for (const [label, run, code] of [
	['primitive list with an error field', () => compileRichMessage(withFields(primitives(), { error: 'read failed' })), 'content/rich-invalid-primitives'],
	['primitive list with acknowledged false', () => compileRichMessage(withFields(primitives(), { acknowledged: false })), 'content/rich-invalid-primitives'],
	['primitive record with an error field', () => compileRichMessage([{ kind: 'text', text: 'hello', error: 'read failed' }]), 'content/rich-invalid-primitive'],
	['primitive record with errors', () => compileRichMessage([{ kind: 'text', text: 'hello', errors: ['read failed'] }]), 'content/rich-invalid-primitive'],
	['edit key with an error field', () => buildRichEdit({ ...KEY, error: 'read failed' }, primitives()), 'content/rich-invalid-key'],
	['edit key with acknowledged false', () => buildRichEdit({ ...KEY, acknowledged: false }, primitives()), 'content/rich-invalid-key'],
	[
		'edit bytes with an error field',
		() => parseRichEdit(withFields(new Uint8Array(buildRichEdit(KEY, primitives()).protoBytes), { error: 'read failed' })),
		'content/rich-edit-invalid'
	],
	[
		'edit bytes with acknowledged false',
		() => parseRichEdit(withFields(new Uint8Array(buildRichEdit(KEY, primitives()).protoBytes), { acknowledged: false })),
		'content/rich-edit-invalid'
	]
]) {
	test(`fix2369: ${label} refuses ${code}`, () => {
		assert.throws(run, (err) => err.code === code)
	})
}

test('fix2369 contrast: an error-only primitive refuses rich-invalid-primitive', () => {
	assert.throws(() => compileRichMessage([{ error: 'read failed' }]), (err) => err.code === 'content/rich-invalid-primitive')
})
