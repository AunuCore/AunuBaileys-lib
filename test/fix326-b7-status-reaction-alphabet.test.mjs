// fix326-b7-status-reaction-alphabet — batch 3.0.26
// item 108 (HB-1018 addendum 109): status reactions
// accepted whitespace-only text and control bytes the
// newsletter reaction refuses. The display alphabet
// now binds; the empty string stays the removal form.
// Trials fail without the fix; controls pin healthy
// reactions and removal.

import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { buildStatusReactionPlan } from '../dist/esm/services/status-interactions.js'

const hasCode = (code) => (err) => err instanceof KernelError && err.code === code
const base = { id: 'm1', author: '628222@s.whatsapp.net', own: '628111@s.whatsapp.net' }

test('item 108: blank and control-bearing reactions refuse', () => {
	assert.throws(() => buildStatusReactionPlan({ ...base, reaction: '   ' }), hasCode('status-interactions/invalid-input'))
	assert.throws(() => buildStatusReactionPlan({ ...base, reaction: '' }), hasCode('status-interactions/invalid-input'))
	assert.throws(() => buildStatusReactionPlan({ ...base, reaction: 'a‮b' }), hasCode('status-interactions/invalid-input'))
})

test('item 108: controls — a healthy reaction and the removal form build', () => {
	assert.equal(buildStatusReactionPlan({ ...base, reaction: '👍' }).content.reaction.text, '👍')
	assert.equal(buildStatusReactionPlan({ ...base, reaction: '' }).content.reaction.text, '')
	assert.equal(buildStatusReactionPlan(base).content.reaction.text, '')
})
