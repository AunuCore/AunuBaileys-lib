// fix2440 (HB-1004 addendum 403): a lawful identity map,
// pnFor/lidFor lookup, refresh or clock slot carrying
// definitive failure fields was accepted and mentions were
// rewritten through it. It now refuses the invalid-identity
// / invalid-mention-reconciler verdict of its path. Offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { MentionReconciler, reconcileMentions } from '../dist/esm/services/content.js'

const PN = '628333@s.whatsapp.net'
const LID = '111222333@lid'
const content = () => ({ extendedText: { text: 'Halo @111222333', mentions: [LID] } })
const identity = () => ({
	pnFor: (jid) => (jid === LID ? PN : undefined),
	lidFor: (jid) => (jid === PN ? LID : undefined)
})
const withFields = (value, fields) => Object.assign(value, fields)

test('fix2440 control: lawful identity rewrites the LID mention to PN', () => {
	assert.deepEqual(reconcileMentions(content(), identity()), {
		extendedText: { text: 'Halo @628333', mentions: [PN] }
	})
	const reconciler = new MentionReconciler({ identity: identity(), refreshGroupParticipants: () => {}, now: () => 0 })
	reconciler.dispose()
})

for (const [label, make] of [
	['identity with an error field', () => ({ ...identity(), error: 'read failed' })],
	['pnFor slot with an error field', () => { const id = identity(); id.pnFor = withFields(id.pnFor, { error: 'read failed' }); return id }],
	['lidFor slot with acknowledged false', () => { const id = identity(); id.lidFor = withFields(id.lidFor, { acknowledged: false }); return id }]
]) {
	test(`fix2440: ${label} refuses content/invalid-identity`, () => {
		assert.throws(() => reconcileMentions(content(), make()), (err) => err.code === 'content/invalid-identity')
	})
}

for (const [label, options] of [
	['refresh slot with an error field', { refreshGroupParticipants: withFields(() => {}, { error: 'read failed' }) }],
	['now slot with acknowledged false', { now: withFields(() => 0, { acknowledged: false }) }]
]) {
	test(`fix2440: ctor ${label} refuses config/invalid-mention-reconciler`, () => {
		assert.throws(
			() => new MentionReconciler({ identity: identity(), ...options }),
			(err) => err.code === 'config/invalid-mention-reconciler'
		)
	})
}

test('fix2440 contrast: error-only identity refuses content/invalid-identity', () => {
	assert.throws(() => reconcileMentions(content(), { error: 'read failed' }), (err) => err.code === 'content/invalid-identity')
})
