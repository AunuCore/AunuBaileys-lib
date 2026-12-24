// fix2053 (HB-982 addendum 231): the channel-status publish
// builder stamped an overlong id/type whole on the stanza (and
// type returned whole to the postStatus caller), outside the
// clean-identifier binding mediaId/mediaType take. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { buildChannelStatusPublishNode } from '../dist/esm/services/newsletter-status.js'

const JID = '120363000@newsletter'
const CONTENT = { text: 'Halo status' }
const hasCode = (code) => (err) => err && err.code === code

test('fix2053: an overlong publish id is refused', () => {
	assert.throws(
		() => buildChannelStatusPublishNode({ jid: JID, id: 'x'.repeat(257), content: CONTENT }),
		hasCode('newsletter-status/invalid-input')
	)
})

test('fix2053: an overlong publish type is refused', () => {
	assert.throws(
		() => buildChannelStatusPublishNode({ jid: JID, id: 'STATUS-1', content: CONTENT, type: 'x'.repeat(1_000_000) }),
		hasCode('newsletter-status/invalid-input')
	)
})

test('fix2053 control: short id/type and defaults still build', () => {
	const node = buildChannelStatusPublishNode({ jid: JID, id: 'STATUS-1', content: CONTENT })
	assert.equal(node.attrs.id, 'STATUS-1')
	assert.equal(node.attrs.type, 'text')
	const typed = buildChannelStatusPublishNode({ jid: JID, id: 'x'.repeat(256), content: CONTENT, type: 'text' })
	assert.equal(typed.attrs.id.length, 256)
})
