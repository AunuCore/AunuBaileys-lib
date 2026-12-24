// fix2262 (HB-1015 addendum 129): a pairing ref nested under
// a definitive refusal field — iq/link/ref node, a content
// array, or the ref bytes — was still extracted (fix2170
// judged only the top-level answer). The candidate now
// falls, like the error-only/ghost answer yields undefined.

import assert from 'node:assert/strict'
import test from 'node:test'

import { extractPairingReference } from '../dist/esm/kernel/session/pairing-code.js'

const withFields = (value, fields) => Object.assign(value, fields)
const refNode = () => ({ tag: 'ref', attrs: {}, content: Buffer.from('REF-3232') })
const linkNode = () => ({ tag: 'link_code_companion_reg', attrs: {}, content: [refNode()] })
const iqNode = () => ({ tag: 'iq', attrs: { type: 'result' }, content: [linkNode()] })

test('fix2262 control: a lawful nested ref extracts', () => {
	assert.equal(extractPairingReference(iqNode())?.toString(), 'REF-3232')
	// Legacy no-data fields stay lawful in this domain.
	const legacy = iqNode()
	legacy.content[0] = withFields(linkNode(), { error: 0 })
	assert.equal(extractPairingReference(legacy)?.toString(), 'REF-3232')
	assert.equal(extractPairingReference({ error: 'refused' }), undefined)
	assert.equal(extractPairingReference(undefined), undefined)
})

for (const [label, build] of [
	['iq node error', () => withFields(iqNode(), { error: 'refused' })],
	['iq content array error', () => {
		const node = iqNode()
		node.content = withFields(node.content, { error: 'refused' })
		return node
	}],
	['link node error', () => {
		const node = iqNode()
		node.content[0] = withFields(linkNode(), { error: 'refused' })
		return node
	}],
	['link content array acknowledged-false', () => {
		const node = iqNode()
		node.content[0].content = withFields(node.content[0].content, { acknowledged: false })
		return node
	}],
	['ref child acknowledged-false', () => {
		const node = iqNode()
		node.content[0].content[0] = withFields(refNode(), { acknowledged: false })
		return node
	}],
	['ref bytes error', () => {
		const node = iqNode()
		node.content[0].content[0].content = withFields(Buffer.from('REF-3232'), { error: 'refused' })
		return node
	}],
	['link own bytes error', () => ({
		tag: 'iq',
		attrs: { type: 'result' },
		content: [{ tag: 'link_code_companion_reg', attrs: {}, content: withFields(Buffer.from('REF-3232'), { error: 'refused' }) }]
	})]
]) {
	test(`fix2262: ${label} yields no ref`, () => {
		assert.equal(extractPairingReference(build()), undefined)
	})
}

test('fix2262: a definitive candidate falls to the next lawful ref', () => {
	const node = iqNode()
	node.content[0].content = [
		withFields(refNode(), { error: 'refused' }),
		{ tag: 'ref', attrs: {}, content: Buffer.from('REF-LAWFUL') }
	]
	assert.equal(extractPairingReference(node)?.toString(), 'REF-LAWFUL')
})
