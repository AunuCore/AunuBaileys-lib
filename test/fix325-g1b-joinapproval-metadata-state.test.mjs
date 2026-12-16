// fix325-g1b-joinapproval-metadata-state.test.mjs — batch 3.0.25 G1b
// item 263 (HB-914 addendum 15): parse metadata joinApprovalMode was presence-only — group_join/community_join state="off" read as true, and an unrecorded state was fabricated true
// Trials fail without the fix; controls pin healthy input.


import assert from 'node:assert/strict'
import test from 'node:test'

import { parseCommunityNode } from '../dist/esm/services/communities.js'
import { parseGroupNode } from '../dist/esm/services/groups.js'

const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })

const groupWith = (children) => node('group', { id: '120363000000000111', subject: 'Grup', size: '0' }, children)
const communityWith = (children) => node('community', { id: '120363000000000222', subject: 'Komunitas', size: '0' }, [node('parent', {}), ...children])

test('item 263: a stated group_join state="off" parses as approval mode off', () => {
	const metadata = parseGroupNode(groupWith([node('membership_approval_mode', {}, [node('group_join', { state: 'off' })])]))
	assert.equal(metadata.joinApprovalMode, false)
})

test('item 263: a stated community_join state="off" parses as approval mode off', () => {
	const metadata = parseCommunityNode(communityWith([node('membership_approval_mode', {}, [node('community_join', { state: 'off' })])]))
	assert.equal(metadata.joinApprovalMode, false)
})

test('item 263: an unrecorded state fabricates no ON in either parser', () => {
	assert.equal(parseGroupNode(groupWith([node('membership_approval_mode', {}, [node('group_join', { state: 'bogus' })])])).joinApprovalMode, false)
	assert.equal(parseCommunityNode(communityWith([node('membership_approval_mode', {}, [node('community_join', { state: 'bogus' })])])).joinApprovalMode, false)
})

test('item 263 control: state="on", bare presence, and absence keep their readings', () => {
	assert.equal(parseGroupNode(groupWith([node('membership_approval_mode', {}, [node('group_join', { state: 'on' })])])).joinApprovalMode, true)
	assert.equal(parseCommunityNode(communityWith([node('membership_approval_mode', {}, [node('community_join', { state: 'on' })])])).joinApprovalMode, true)
	assert.equal(parseGroupNode(groupWith([node('membership_approval_mode', {})])).joinApprovalMode, true)
	assert.equal(parseCommunityNode(communityWith([node('membership_approval_mode', {})])).joinApprovalMode, true)
	assert.equal(parseGroupNode(groupWith([])).joinApprovalMode, false)
	assert.equal(parseCommunityNode(communityWith([])).joinApprovalMode, false)
})

test('item 263 control: an unrecorded first state does not shadow a recorded state behind it', () => {
	const metadata = parseGroupNode(
		groupWith([
			node('membership_approval_mode', {}, [node('group_join', { state: 'bogus' }), node('group_join', { state: 'on' })])
		])
	)
	assert.equal(metadata.joinApprovalMode, true)
})
