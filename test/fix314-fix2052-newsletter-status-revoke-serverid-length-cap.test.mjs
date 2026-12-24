// fix2052 (HB-982 addendum 230): the revoke builder carried an
// overlong serverId whole as the stanza server_id, outside the
// identifier cap the reaction builder enforces. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { buildNewsletterStatusRevokeNode } from '../dist/esm/services/newsletter-status.js'

const JID = '120363000@newsletter'
const hasCode = (code) => (err) => err && err.code === code

test('fix2052: an overlong revoke serverId is refused', () => {
	assert.throws(
		() => buildNewsletterStatusRevokeNode({ jid: JID, serverId: 'x'.repeat(257) }),
		hasCode('newsletter-status/invalid-input')
	)
	assert.throws(
		() => buildNewsletterStatusRevokeNode({ jid: JID, serverId: 'x'.repeat(1_000_000) }),
		hasCode('newsletter-status/invalid-input')
	)
})

test('fix2052 control: a serverId at the cap still builds', () => {
	const node = buildNewsletterStatusRevokeNode({ jid: JID, serverId: 'x'.repeat(256) })
	assert.equal(node.attrs.server_id.length, 256)
	assert.equal(buildNewsletterStatusRevokeNode({ jid: JID, serverId: 'S1' }).attrs.server_id, 'S1')
})
