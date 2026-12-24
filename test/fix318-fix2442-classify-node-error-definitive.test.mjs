// fix2442 (HB-1015 addendum 143): a lawful 429 NACK stanza
// carrying a definitive refusal field on the node, its
// content array, the error child, or either attrs record
// still classified session/rate-limited. Every layer now
// takes the definitive judgement and classifies as no
// error shape (undefined), like the error-only contrast.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { classifyNodeError } from '../dist/esm/kernel/session/pairing-code.js'

const FIELDS = [
	['error', 'read failed'],
	['errors', [{ message: 'read failed' }]],
	['acknowledged', false]
]

const nack = () => ({
	tag: 'iq',
	attrs: { type: 'error' },
	content: [{ tag: 'error', attrs: { code: '429', retry_after_ms: '5000' } }]
})

const layers = [
	['node', (node, field, value) => Object.assign(node, { [field]: value })],
	['content array', (node, field, value) => Object.assign(node.content, { [field]: value })],
	['error child', (node, field, value) => Object.assign(node.content[0], { [field]: value })],
	['child attrs', (node, field, value) => Object.assign(node.content[0].attrs, { [field]: value })],
	['own attrs', (node) => {
		node.attrs = { code: '429' }
		node.content = []
		return node
	}]
]

test('fix2442 control: a plain 429 NACK still classifies rate-limited', () => {
	const classified = classifyNodeError(nack())
	assert.equal(classified.code, 'session/rate-limited')
	assert.equal(classified.retryAfterMs, 5000)
	assert.equal(classifyNodeError({ code: '429' }).code, 'session/rate-limited')
	// Legacy no-data fields stay lawful in this domain.
	assert.equal(classifyNodeError(Object.assign(nack(), { error: 0, errors: [] })).code, 'session/rate-limited')
})

for (const [layer, apply] of layers) {
	for (const [field, value] of FIELDS) {
		test(`fix2442: definitive ${field} on the ${layer} classifies undefined`, () => {
			const node = nack()
			if (layer === 'own attrs') {
				apply(node)
				node.attrs[field] = value
			} else {
				apply(node, field, value)
			}

			assert.equal(classifyNodeError(node), undefined)
		})
	}
}

for (const [field, value] of FIELDS) {
	test(`fix2442: definitive ${field} on a plain attrs record classifies undefined`, () => {
		assert.equal(classifyNodeError({ code: '429', [field]: value }), undefined)
	})
}

test('fix2442 contrast: an error-only shape classifies undefined', () => {
	assert.equal(classifyNodeError({ error: 'read failed' }), undefined)
})
