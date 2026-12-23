// fix311-1751 — HB-729 addendum 54: a typo'd reaction key was
// dropped silently and the builder produced a REMOVAL node; an
// oversize serverId/reaction code rode verbatim. Unknown keys
// refuse and both strings take their sibling caps. Offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { buildNewsletterStatusReactionNode } from '../dist/esm/services/newsletter-status.js'

const JID = '120363000000000001@newsletter'
const invalid = (err) => err instanceof KernelError && err.code === 'newsletter-status/invalid-input'

test('fix1751: a typo key refuses instead of building a removal', () => {
	assert.throws(() => buildNewsletterStatusReactionNode({ jid: JID, serverId: 'S1', reactionn: '👍' }), invalid)
	assert.throws(() => buildNewsletterStatusReactionNode({ jid: JID, serverId: 'S1', reaction: '👍', extra: 1 }), invalid)
})

test('fix1751: oversize serverId and reaction code refuse', () => {
	assert.throws(() => buildNewsletterStatusReactionNode({ jid: JID, serverId: 's'.repeat(100000), reaction: '👍' }), invalid)
	assert.throws(() => buildNewsletterStatusReactionNode({ jid: JID, serverId: 'S1', reaction: 'r'.repeat(100000) }), invalid)
})

test('fix1751 control: set and removal still build', () => {
	const set = buildNewsletterStatusReactionNode({ jid: JID, serverId: 'S1', reaction: '👍' })
	assert.equal(set.attrs.edit, undefined)
	assert.equal(set.content[0].attrs.code, '👍')
	const removal = buildNewsletterStatusReactionNode({ jid: JID, serverId: 'S1' })
	assert.equal(removal.attrs.edit, '7')
})
