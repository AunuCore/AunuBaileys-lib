// fix2459 (HB-795 addendum 164): the community twin of
// fix2458 — a lawful field child of a community metadata
// node (description, member_add_mode,
// membership_approval_mode, ephemeral, linked_parent,
// addressing_mode, presence tags) carrying a definitive
// refusal field still stated its setting, although the
// node and its participants were already judged
// (fix2230). The child now skips like an unrecorded one,
// and so does a definitive inner body or community_join.
// Offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { parseCommunityNode } from '../dist/esm/services/communities.js'

const node = (tag, attrs = {}, content, extra = {}) => ({
	tag,
	attrs,
	...(content !== undefined ? { content } : {}),
	...extra
})
const communityWith = (children) =>
	node('community', { id: '120363000000000001', subject: 'SEED', size: '1' }, [
		node('participant', { jid: '628111@s.whatsapp.net' }, []),
		...children
	])

const description = (extra = {}, bodyExtra = {}, bodyText = 'hello') =>
	node('description', { id: 'D1' }, [node('body', {}, bodyText, bodyExtra)], extra)
const memberAdd = (extra = {}) => node('member_add_mode', {}, 'all_member_add', extra)
const approval = (extra = {}, joinExtra = {}, state = 'on') =>
	node('membership_approval_mode', {}, [node('community_join', { state }, undefined, joinExtra)], extra)
const ephemeral = (extra = {}) => node('ephemeral', { expiration: '3600' }, undefined, extra)
const linkedParent = (extra = {}) => node('linked_parent', { jid: '999@g.us' }, undefined, extra)
const addressing = (extra = {}) => node('addressing_mode', {}, 'lid', extra)
const lawfulFields = () => [
	description(),
	memberAdd(),
	approval(),
	ephemeral(),
	linkedParent(),
	addressing(),
	node('announcement'),
	node('locked'),
	node('parent')
]

test('fix2459 control: lawful field children state every setting', () => {
	const metadata = parseCommunityNode(communityWith(lawfulFields()))
	assert.equal(metadata.description, 'hello')
	assert.equal(metadata.descriptionId, 'D1')
	assert.equal(metadata.memberAddMode, 'all_member')
	assert.equal(metadata.joinApprovalMode, true)
	assert.equal(metadata.ephemeralDuration, 3600)
	assert.equal(metadata.linkedParent, '999@g.us')
	assert.equal(metadata.addressingMode, 'lid')
	assert.equal(metadata.announce, true)
	assert.equal(metadata.restrict, true)
	assert.equal(metadata.isCommunity, true)
})

test('fix2459 contrast: absent field children state nothing', () => {
	const metadata = parseCommunityNode(communityWith([]))
	assert.equal(metadata.description, undefined)
	assert.equal(metadata.memberAddMode, 'admin')
	assert.equal(metadata.joinApprovalMode, false)
	assert.equal(metadata.ephemeralDuration, undefined)
	assert.equal(metadata.linkedParent, undefined)
	assert.equal(metadata.addressingMode, undefined)
	assert.equal(metadata.announce, false)
	assert.equal(metadata.restrict, false)
	assert.equal(metadata.isCommunity, false)
})

test('fix2459: definitive field children skip like unrecorded ones', () => {
	for (const extra of [{ error: 'refused' }, { acknowledged: false }]) {
		const metadata = parseCommunityNode(
			communityWith([
				description(extra),
				memberAdd(extra),
				approval(extra),
				ephemeral(extra),
				linkedParent(extra),
				addressing(extra),
				node('announcement', {}, undefined, extra),
				node('locked', {}, undefined, extra),
				node('parent', {}, undefined, extra),
				node('default_sub_community', {}, undefined, extra)
			])
		)
		assert.equal(metadata.description, undefined, JSON.stringify(extra))
		assert.equal(metadata.descriptionId, undefined, JSON.stringify(extra))
		assert.equal(metadata.memberAddMode, 'admin', JSON.stringify(extra))
		assert.equal(metadata.joinApprovalMode, false, JSON.stringify(extra))
		assert.equal(metadata.ephemeralDuration, undefined, JSON.stringify(extra))
		assert.equal(metadata.linkedParent, undefined, JSON.stringify(extra))
		assert.equal(metadata.addressingMode, undefined, JSON.stringify(extra))
		assert.equal(metadata.announce, false, JSON.stringify(extra))
		assert.equal(metadata.restrict, false, JSON.stringify(extra))
		assert.equal(metadata.isCommunity, false, JSON.stringify(extra))
	}
})

test('fix2459: a field child whose content array carries the refusal skips', () => {
	const child = description()
	child.content.error = 'refused'
	const metadata = parseCommunityNode(communityWith([child]))
	assert.equal(metadata.description, undefined)
	assert.equal(metadata.descriptionId, undefined)
})

test('fix2459: lawful field children behind definitive ones still win', () => {
	const extra = { error: 'refused' }
	const metadata = parseCommunityNode(
		communityWith([
			description(extra),
			description({}, {}, 'lawful'),
			memberAdd(extra),
			memberAdd(),
			ephemeral(extra),
			ephemeral(),
			linkedParent(extra),
			linkedParent(),
			addressing(extra),
			addressing()
		])
	)
	assert.equal(metadata.description, 'lawful')
	assert.equal(metadata.memberAddMode, 'all_member')
	assert.equal(metadata.ephemeralDuration, 3600)
	assert.equal(metadata.linkedParent, '999@g.us')
	assert.equal(metadata.addressingMode, 'lid')
})

test('fix2459: a definitive inner body skips; a lawful body behind it wins', () => {
	const refusedOnly = parseCommunityNode(communityWith([description({}, { error: 'refused' })]))
	assert.equal(refusedOnly.description, undefined)
	assert.equal(refusedOnly.descriptionId, 'D1', 'the lawful description child still names its version')
	const both = node('description', { id: 'D2' }, [
		node('body', {}, 'refused body', { acknowledged: false }),
		node('body', {}, 'lawful body')
	])
	assert.equal(parseCommunityNode(communityWith([both])).description, 'lawful body')
})

test('fix2459: a definitive inner community_join skips; a lawful state behind it wins', () => {
	const metadata = parseCommunityNode(
		communityWith([
			node('membership_approval_mode', {}, [
				node('community_join', { state: 'on' }, undefined, { error: 'refused' }),
				node('community_join', { state: 'off' })
			])
		])
	)
	assert.equal(metadata.joinApprovalMode, false)
	// Skipping the only inner state leaves the lawful outer
	// child's bare-presence reading, exactly like a
	// membership_approval_mode with no community_join at all.
	const bare = parseCommunityNode(communityWith([approval({}, { error: 'refused' }, 'off')]))
	assert.equal(bare.joinApprovalMode, true)
})

test('fix2459: an empty error field on a field child states nothing', () => {
	const metadata = parseCommunityNode(communityWith([description({ error: '' }), addressing({ error: [] })]))
	assert.equal(metadata.description, 'hello')
	assert.equal(metadata.addressingMode, 'lid')
})
