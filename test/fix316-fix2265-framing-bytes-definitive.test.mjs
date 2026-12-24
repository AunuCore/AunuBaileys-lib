// fix2265 (HB-527 addendum 10): lawful routing/payload/
// chunk bytes beside a definitive refusal field still
// framed and reassembled identically to the control. They
// now take the same session/bad-routing-info / bad-frame
// verdicts as the error-only shapes.

import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { FrameReassembler, buildStreamIntro, frameMessage } from '../dist/esm/kernel/session/noise.js'

const isCode = (code) => (err) => err instanceof KernelError && err.code === code
const withFields = (bytes, fields) => Object.assign(Buffer.from(bytes), fields)

test('fix2265 control: lawful bytes intro, frame, and reassemble', () => {
	assert.equal(buildStreamIntro(Buffer.from([1, 2, 3, 4])).length, 15)
	assert.deepEqual([...frameMessage(Buffer.from('hi'))], [0, 0, 2, 104, 105])
	const reassembler = new FrameReassembler()
	try {
		const frames = reassembler.push(frameMessage(Buffer.from('hi')))
		assert.equal(frames.length, 1)
		assert.equal(Buffer.from(frames[0]).toString(), 'hi')
	} finally {
		reassembler.dispose()
	}
	// Legacy no-data fields stay lawful in this domain.
	assert.equal(buildStreamIntro(withFields([1, 2, 3, 4], { error: 0 })).length, 15)
	assert.deepEqual([...frameMessage(withFields(Buffer.from('hi'), { error: [] }))], [0, 0, 2, 104, 105])
})

test('fix2265: definitive routing bytes refuse the intro', () => {
	assert.throws(() => buildStreamIntro(withFields([1, 2, 3, 4], { error: 'refused' })), isCode('session/bad-routing-info'))
	assert.throws(() => buildStreamIntro(withFields([], { acknowledged: false })), isCode('session/bad-routing-info'))
})

test('fix2265: definitive payload bytes refuse framing', () => {
	assert.throws(() => frameMessage(withFields(Buffer.from('hi'), { error: 'refused' })), isCode('session/bad-frame'))
})

test('fix2265: definitive chunk bytes refuse reassembly and absorb nothing', () => {
	const reassembler = new FrameReassembler()
	try {
		assert.throws(
			() => reassembler.push(withFields(frameMessage(Buffer.from('hi')), { acknowledged: false })),
			isCode('session/bad-frame')
		)
		const frames = reassembler.push(frameMessage(Buffer.from('hi')))
		assert.equal(frames.length, 1)
		assert.equal(Buffer.from(frames[0]).toString(), 'hi')
	} finally {
		reassembler.dispose()
	}
})
