// fix2449 (HB-982 addendum 265): a lawful node carrying a
// definitive refusal field on the node, its content array,
// a child, or its content bytes encoded byte-identical to
// the control, and a definitive frame decoded identically.
// Encode now refuses codec/invalid-node and decode
// codec/invalid-frame, the error-only verdicts. Fully
// offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { decodeNode } from '../dist/esm/kernel/codec/decode.js'
import { encodeNode } from '../dist/esm/kernel/codec/encode.js'

const FIELDS = [
	['error', 'read failed'],
	['errors', [{ message: 'read failed' }]],
	['acknowledged', false]
]

const node = () => ({
	tag: 'iq',
	attrs: { type: 'get' },
	content: [{ tag: 'ping', attrs: {}, content: Buffer.from([1, 2, 3]) }]
})

const isCode = (code) => (err) => err.code === code

test('fix2449 control: a plain node encodes and its frame decodes', () => {
	const frame = encodeNode(node())
	assert.equal(decodeNode(frame).tag, 'iq')
	// Legacy no-data fields stay lawful in this domain.
	assert.deepEqual(encodeNode(Object.assign(node(), { error: 0, errors: [] })), frame)
	assert.equal(decodeNode(Object.assign(Buffer.from(frame), { error: '' })).tag, 'iq')
})

const layers = [
	['node', (value, field, fieldValue) => Object.assign(value, { [field]: fieldValue })],
	['content array', (value, field, fieldValue) => Object.assign(value.content, { [field]: fieldValue })],
	['child node', (value, field, fieldValue) => Object.assign(value.content[0], { [field]: fieldValue })],
	['content bytes', (value, field, fieldValue) => Object.assign(value.content[0].content, { [field]: fieldValue })]
]

for (const [layer, apply] of layers) {
	for (const [field, value] of FIELDS) {
		test(`fix2449: definitive ${field} on the ${layer} refuses invalid-node`, () => {
			const candidate = node()
			apply(candidate, field, value)
			assert.throws(() => encodeNode(candidate), isCode('codec/invalid-node'))
		})
	}
}

for (const [field, value] of FIELDS) {
	test(`fix2449: a frame with definitive ${field} refuses invalid-frame`, () => {
		const frame = Object.assign(Buffer.from(encodeNode(node())), { [field]: value })
		assert.throws(() => decodeNode(frame), isCode('codec/invalid-frame'))
	})
}

test('fix2449 contrast: error-only shapes keep their verdicts', () => {
	assert.throws(() => encodeNode({ error: 'read failed' }), isCode('codec/invalid-node'))
	assert.throws(() => decodeNode({ error: 'read failed' }), isCode('codec/invalid-frame'))
})
