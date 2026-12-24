// fix2409 (HB-982 addendum 262): a lawful
// buildNewsletterStatusNode input record carrying a
// definitive refusal field still built the newsletter
// status node. It now refuses
// newsletter-status/invalid-input, the error-only
// verdict; empty refusal fields stay lawful. Fully
// offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { buildNewsletterStatusNode } from '../dist/esm/services/newsletter-status.js'

const hasCode = (code) => (err) => err && err.code === code
const makeInput = () => ({ jid: '12345@newsletter', content: { text: 'hi' } })

test('fix2409 control: clean and empty-refusal input still builds the node', () => {
	for (const refusal of [{}, { error: '', errors: [], acknowledged: true }, { error: 0 }]) {
		const node = buildNewsletterStatusNode({ ...makeInput(), ...refusal })
		assert.equal(node.tag, 'message')
		assert.equal(node.attrs.to, '12345@newsletter')
		assert.equal(node.content[0].tag, 'status')
		assert.ok(node.content[0].content.length > 0)
	}
})

test('fix2409: a definitive input record refuses invalid-input', () => {
	for (const refusal of [{ error: 'input failed' }, { acknowledged: false }, { errors: [{ message: 'input failed' }] }]) {
		assert.throws(
			() => buildNewsletterStatusNode({ ...makeInput(), ...refusal }),
			hasCode('newsletter-status/invalid-input')
		)
	}
})

test('fix2409 contrast: an error-only input keeps the invalid-input verdict', () => {
	assert.throws(
		() => buildNewsletterStatusNode({ error: 'input failed' }),
		hasCode('newsletter-status/invalid-input')
	)
})
