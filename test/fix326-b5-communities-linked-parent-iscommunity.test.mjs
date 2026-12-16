// fix326-b5-communities-linked-parent-iscommunity.test.mjs — batch 3.0.26 B5
// item 97 (HB-914 addendum 16): the community parser counted
// a <linked_parent> child as isCommunity while the group
// parser did not — one node, two verdicts. A linked_parent
// marks a sub-group. Trials fail without the fix; controls
// pin the parent-marked community in both parsers.

import assert from 'node:assert/strict'
import test from 'node:test'

import { parseCommunityNode } from '../dist/esm/services/communities.js'
import { parseGroupNode } from '../dist/esm/services/groups.js'

const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })

const groupNode = (children) => node('group', { id: '120363000000000111', subject: 'Grup' }, children)
const communityNode = (children) => node('community', { id: '120363000000000111', subject: 'Grup' }, children)

test('item 97: a linked_parent node is a sub-group in both parsers', () => {
	const children = [node('linked_parent', { jid: '120363000000000099@g.us' })]
	assert.equal(parseGroupNode(groupNode(children)).isCommunity, false)
	assert.equal(parseCommunityNode(communityNode(children)).isCommunity, false, 'the parsers agree: linked_parent names the parent, not this node')
})

test('item 97 control: a parent-marked node is a community in both parsers', () => {
	const children = [node('parent')]
	assert.equal(parseGroupNode(groupNode(children)).isCommunity, true)
	assert.equal(parseCommunityNode(communityNode(children)).isCommunity, true)
})

test('item 97 control: a default_sub_community node is a community in both parsers', () => {
	const children = [node('default_sub_community', { jid: '120363000000000010@g.us' })]
	assert.equal(parseGroupNode(groupNode(children)).isCommunity, true)
	assert.equal(parseCommunityNode(communityNode(children)).isCommunity, true)
})
