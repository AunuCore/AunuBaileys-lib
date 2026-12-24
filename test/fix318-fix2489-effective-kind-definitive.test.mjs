// fix2489 (HB-743 addendum 1): lawful content carrying
// a definitive refusal field still answered its kind
// (richTagCard stamping a secret, text through a forward
// inner) as if the material were sound. Definitive
// content/inner now answers the unknown kind and stamps
// no secret; empty refusal fields stay lawful. Offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { contentStampsMessageSecret, effectiveContentKindOf } from '../dist/esm/services/content.js'

test('fix2489 control: clean and empty-refusal content answers its kind', () => {
	for (const refusal of [{}, { error: '', errors: [], acknowledged: true }, { error: 0 }]) {
		assert.equal(effectiveContentKindOf({ richTagCard: {}, ...refusal }), 'richTagCard')
		assert.equal(contentStampsMessageSecret({ richTagCard: {}, ...refusal }), true)
		assert.equal(effectiveContentKindOf({ forward: { content: { text: 'halo', ...refusal } } }), 'text')
	}
})

test('fix2489: definitive content answers the unknown kind and stamps nothing', () => {
	for (const refusal of [{ error: 'content read failed' }, { acknowledged: false }, { errors: [{ message: 'content read failed' }] }]) {
		assert.equal(effectiveContentKindOf({ richTagCard: {}, ...refusal }), 'unknown')
		assert.equal(contentStampsMessageSecret({ richTagCard: {}, ...refusal }), false)
		assert.equal(contentStampsMessageSecret({ richTagCard: {}, ...refusal }, true), false)
		assert.equal(effectiveContentKindOf({ text: 'halo', ...refusal }), 'unknown')
	}
})

test('fix2489: a definitive forward wrapper or inner answers the unknown kind', () => {
	for (const refusal of [{ error: 'content read failed' }, { acknowledged: false }, { errors: [{ message: 'content read failed' }] }]) {
		assert.equal(effectiveContentKindOf({ forward: { content: { text: 'halo' } }, ...refusal }), 'unknown')
		assert.equal(effectiveContentKindOf({ forward: { content: { text: 'halo', ...refusal } } }), 'unknown')
		assert.equal(effectiveContentKindOf({ forward: { content: { richTagCard: {}, ...refusal } } }), 'unknown')
		assert.equal(contentStampsMessageSecret({ forward: { content: { richTagCard: {}, ...refusal } } }), false)
	}
})

test('fix2489 contrast: error-only content answers the unknown kind and stamps nothing', () => {
	assert.equal(effectiveContentKindOf({ error: 'content read failed' }), 'unknown')
	assert.equal(contentStampsMessageSecret({ error: 'content read failed' }), false)
})
