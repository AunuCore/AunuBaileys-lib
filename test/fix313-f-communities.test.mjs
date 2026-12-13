// Batch F (3.0.13) regression tests: CommunitiesService and the
// group/community parsers.
// - HB-964: communityFetchLinkedGroups fabricated creation/size
//   through a bare Number() parse.
// - HB-968: bare group ids rode community child stanzas verbatim.
// - HB-969: communityCreate / communityCreateGroup returned null
//   on a malformed success response.
// - HB-972: communityUpdateDescription failed when the metadata
//   read failed, though `prev` is optional.
// - HB-979: communityAcceptInvite threw with empty context on a
//   malformed response.
// - HB-983: communityFetchLinkedGroups fabricated isCommunity.
// - HB-897 add. 3: parseGroupNode / parseCommunityNode still
//   accepted whitespace/hex/fraction sizes through Number().
// Fully offline, against a fake port.

import assert from 'node:assert/strict'
import test from 'node:test'

import { CommunitiesService, parseCommunityNode } from '../dist/esm/services/communities.js'
import { parseGroupNode } from '../dist/esm/services/groups.js'

// ---- fake SessionPort -------------------------------------------------------

const node = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) {
		built.content = content
	}

	return built
}

const iqResult = (content, attrs = {}) => node('iq', { type: 'result', ...attrs }, content)

class FakePort {
	constructor() {
		this.queries = []
		this.responder = null
	}

	async query(queriedNode) {
		this.queries.push(queriedNode)
		if (!this.responder) {
			throw new Error('fake port has no responder configured')
		}

		return this.responder(queriedNode)
	}

	sendNode() {}
	onNode() {
		return () => {}
	}

	state() {
		return 'registered'
	}

	creds() {
		return undefined
	}
}

const COMMUNITY_JID = '120363000000000001@g.us'
const GROUP_JID = '120363000000000002@g.us'
const USER_JID = '6281234567890@s.whatsapp.net'

const hasCode = (code) => (error) => {
	assert.equal(error?.code, code)
	return true
}

const serviceWith = (responder) => {
	const port = new FakePort()
	port.responder = responder
	return { port, service: new CommunitiesService(port) }
}

// Responder for communityFetchLinkedGroups: the first query is the
// caller's own group node, the second is the sub_groups listing.
const linkedGroupsRig = (callerGroupChildren, subGroupNodes) =>
	serviceWith((sent) => {
		const child = sent.content[0]
		if (child.tag === 'query') {
			return iqResult([node('group', { id: '120363000000000002', subject: 'Caller' }, callerGroupChildren)])
		}

		return iqResult([node('sub_groups', {}, subGroupNodes)])
	})

// ---- HB-964: linked-group creation/size strictness ---------------------------

test('HB-964: communityFetchLinkedGroups omits non-strict creation/size values instead of fabricating them', async () => {
	const bad = [
		{ creation: 'Infinity', size: '-3' },
		{ creation: '-5', size: ' ' },
		{ creation: '1e400', size: '0x10' },
		{ creation: '1700000000.9', size: '7.5' },
		{ creation: '9007199254740993', size: '9007199254740993' }
	]
	const { service } = linkedGroupsRig(
		[node('parent')],
		bad.map((attrs, index) => node('group', { id: `12036300000000010${index}`, subject: `Sub ${index}`, ...attrs }))
	)
	const result = await service.communityFetchLinkedGroups(GROUP_JID)
	assert.equal(result.linkedGroups.length, bad.length)
	for (const entry of result.linkedGroups) {
		assert.equal(entry.creation, undefined, `creation must be omitted for ${JSON.stringify(entry)}`)
		assert.equal(entry.size, undefined, `size must be omitted for ${JSON.stringify(entry)}`)
	}
})

test('HB-964 control: valid creation/size values still surface in linked groups', async () => {
	const { service } = linkedGroupsRig(
		[node('parent')],
		[node('group', { id: '120363000000000010', subject: 'Sub', creator: USER_JID, creation: '1700000001', size: '5' })]
	)
	const result = await service.communityFetchLinkedGroups(GROUP_JID)
	assert.deepEqual(result.linkedGroups, [{ id: '120363000000000010@g.us', subject: 'Sub', creation: 1700000001, owner: USER_JID, size: 5 }])
})

// ---- HB-983: isCommunity comes from the group parser --------------------------

test('HB-983: a plain group is not reported as a community by communityFetchLinkedGroups', async () => {
	const { service } = linkedGroupsRig([], [])
	const result = await service.communityFetchLinkedGroups(GROUP_JID)
	assert.equal(result.isCommunity, false)
	assert.equal(result.communityJid, GROUP_JID)
})

test('HB-983 controls: a community node reports true and a sub-group resolves its parent', async () => {
	const community = linkedGroupsRig([node('parent')], [])
	assert.equal((await community.service.communityFetchLinkedGroups(GROUP_JID)).isCommunity, true)

	const parentJid = '120363000000000099@g.us'
	const sub = linkedGroupsRig([node('linked_parent', { jid: parentJid })], [])
	const subResult = await sub.service.communityFetchLinkedGroups(GROUP_JID)
	assert.equal(subResult.isCommunity, false)
	assert.equal(subResult.communityJid, parentJid)
})

// ---- HB-968: bare ids normalized in child stanzas ------------------------------

test('HB-968: communityLeave normalizes a bare id in the <community> child', async () => {
	const { port, service } = serviceWith(() => iqResult([]))
	await service.communityLeave('123456789')
	const sent = port.queries[0]
	// HB-1035 add. 15 facet 6 (3.0.22): server-bound `to` uses the
	// dictionary-token form ('g.us'), the healthy recorded encoding.
	assert.equal(sent.attrs.to, 'g.us')
	assert.equal(sent.content[0].tag, 'leave')
	assert.equal(sent.content[0].content[0].tag, 'community')
	assert.equal(sent.content[0].content[0].attrs.id, '123456789@g.us')
})

test('HB-968: communityLinkGroup normalizes a bare group id in the <link> child', async () => {
	const { port, service } = serviceWith(() => iqResult([]))
	await service.communityLinkGroup('111', '222@g.us')
	const sent = port.queries[0]
	assert.equal(sent.attrs.to, '222@g.us')
	assert.equal(sent.content[0].content[0].tag, 'link')
	assert.equal(sent.content[0].content[0].attrs.jid, '111@g.us')
})

test('HB-968: communityUnlinkGroup normalizes a bare group id in the <unlink> child', async () => {
	const { port, service } = serviceWith(() => iqResult([]))
	await service.communityUnlinkGroup('111', '222@g.us')
	const sent = port.queries[0]
	assert.equal(sent.attrs.to, '222@g.us')
	assert.equal(sent.content[0].tag, 'unlink')
	assert.equal(sent.content[0].attrs.jid, '111@g.us')
})

test('HB-968: communityCreateGroup normalizes a bare parent id in the <linked_parent> child', async () => {
	const { port, service } = serviceWith(() => iqResult([node('group', { id: '120363000000000010', subject: 'Sub' }, [])]))
	await service.communityCreateGroup('Sub', [USER_JID], '444')
	const create = port.queries[0].content[0]
	const linkedParent = create.content.find((child) => child.tag === 'linked_parent')
	assert.equal(linkedParent.attrs.jid, '444@g.us')
})

test('HB-968 control: a full jid rides the child stanza unchanged', async () => {
	const { port, service } = serviceWith(() => iqResult([]))
	await service.communityLeave('123456789@g.us')
	assert.equal(port.queries[0].content[0].content[0].attrs.id, '123456789@g.us')
})

// ---- HB-969: malformed create responses throw with recovery context -------------

test('HB-969: communityCreate throws communities/invalid-response with recovery context on a malformed reply', async () => {
	const { port, service } = serviceWith(() => iqResult([]))
	await assert.rejects(
		service.communityCreate('My Community', 'desc'),
		(error) => {
			assert.equal(error?.code, 'communities/invalid-response')
			assert.equal(error?.context?.subject, 'My Community')
			assert.equal(error?.context?.recovery, 'fetchAllParticipating')
			assert.equal(typeof error?.context?.parseError, 'string')
			return true
		}
	)
	assert.equal(port.queries.length, 1, 'the create stanza was sent before the failure')
})

test('HB-969: communityCreateGroup throws communities/invalid-response with recovery context on a malformed reply', async () => {
	const { port, service } = serviceWith(() => iqResult([]))
	await assert.rejects(
		service.communityCreateGroup('Sub', [USER_JID], COMMUNITY_JID),
		(error) => {
			assert.equal(error?.code, 'communities/invalid-response')
			assert.equal(error?.context?.subject, 'Sub')
			assert.deepEqual(error?.context?.participants, [USER_JID])
			assert.equal(error?.context?.recovery, 'fetchAllParticipating')
			assert.equal(typeof error?.context?.parseError, 'string')
			return true
		}
	)
	assert.equal(port.queries.length, 1, 'the create stanza was sent before the failure')
})

test('HB-969 control: a well-formed create reply still resolves with metadata', async () => {
	const { service } = serviceWith(() => iqResult([node('group', { id: '120363000000000009', subject: 'Fresh' }, [])]))
	const created = await service.communityCreate('Fresh')
	assert.equal(created.id, '120363000000000009@g.us')
})

// ---- HB-972: communityUpdateDescription survives a failed read -------------------

test('HB-972: communityUpdateDescription still writes (set) when the metadata read fails', async () => {
	let descriptionSets = 0
	let seenPrev = 'unset'
	const { service } = serviceWith((sent) => {
		const child = sent.content?.[0]
		if (child?.tag === 'description') {
			descriptionSets += 1
			seenPrev = child.attrs.prev
			return iqResult([])
		}

		throw new Error('read boom')
	})
	const id = await service.communityUpdateDescription(COMMUNITY_JID, 'brand new description')
	assert.match(id, /^[0-9a-f]{12}$/)
	assert.equal(descriptionSets, 1, 'the write must be attempted even though the read failed')
	assert.equal(seenPrev, undefined, 'the degraded write carries no prev')
})

test('HB-972: communityUpdateDescription still writes (delete) when the metadata read fails', async () => {
	let descriptionSets = 0
	const { service } = serviceWith((sent) => {
		const child = sent.content?.[0]
		if (child?.tag === 'description') {
			descriptionSets += 1
			assert.equal(child.attrs.delete, 'true')
			assert.equal(child.attrs.prev, undefined)
			return iqResult([])
		}

		throw new Error('read boom')
	})
	await service.communityUpdateDescription(COMMUNITY_JID)
	assert.equal(descriptionSets, 1, 'the delete must be attempted even though the read failed')
})

test('HB-972 control: a healthy read still supplies prev to the community description write', async () => {
	let seenPrev
	const { service } = serviceWith((sent) => {
		const child = sent.content?.[0]
		if (child?.tag === 'description') {
			seenPrev = child.attrs.prev
			return iqResult([])
		}

		return iqResult([
			node('community', { id: '120363000000000001', subject: 'C' }, [
				node('description', { id: 'desc-1' }, [node('body', {}, new TextEncoder().encode('old text'))])
			])
		])
	})
	await service.communityUpdateDescription(COMMUNITY_JID, 'newer text')
	assert.equal(seenPrev, 'desc-1')
})

// ---- HB-979: communityAcceptInvite error context ---------------------------------

test('HB-979: a malformed communityAcceptInvite reply carries inviteCode and recovery', async () => {
	for (const reply of [iqResult([]), iqResult([node('community', {})])]) {
		const { port, service } = serviceWith(() => reply)
		await assert.rejects(
			service.communityAcceptInvite('CODE979'),
			(error) => {
				assert.equal(error?.code, 'communities/invalid-response')
				assert.equal(error?.context?.inviteCode, 'CODE979')
				assert.equal(error?.context?.recovery, 'communityFetchAllParticipating')
				return true
			}
		)
		assert.equal(port.queries.length, 1, 'the invite stanza was sent before the failure')
	}
})

test('HB-979 control: a well-formed accept reply still resolves with the community jid', async () => {
	const { service } = serviceWith(() => iqResult([node('community', { jid: COMMUNITY_JID })]))
	assert.equal(await service.communityAcceptInvite('CODE-OK'), COMMUNITY_JID)
})

// ---- HB-897 add. 3: parser size strictness -----------------------------------------

const groupNodeWithSize = (size) =>
	node('group', { id: '120363000000000002', subject: 'G', ...(size !== undefined ? { size } : {}) }, [
		node('participant', { jid: USER_JID }),
		node('participant', { jid: '6281234567891@s.whatsapp.net' })
	])

const communityNodeWithSize = (size) =>
	node('community', { id: '120363000000000001', subject: 'C', ...(size !== undefined ? { size } : {}) }, [
		node('participant', { jid: USER_JID }),
		node('participant', { jid: '6281234567891@s.whatsapp.net' })
	])

test('HB-897 add. 3: parseGroupNode falls back to the participant count for whitespace, hex and fraction sizes', () => {
	for (const bad of [' ', '0x10', '1.5']) {
		assert.equal(parseGroupNode(groupNodeWithSize(bad)).size, 2, `size ${JSON.stringify(bad)} must fall back`)
	}
})

test('HB-897 add. 3: parseCommunityNode falls back to the participant count for whitespace, hex and fraction sizes', () => {
	for (const bad of [' ', '0x10', '1.5']) {
		assert.equal(parseCommunityNode(communityNodeWithSize(bad)).size, 2, `size ${JSON.stringify(bad)} must fall back`)
	}
})

test('HB-897 add. 3 controls: valid, zero and absent sizes keep their recorded readings in both parsers', () => {
	assert.equal(parseGroupNode(groupNodeWithSize('50')).size, 50)
	// HB-897 addendum 4 (batch 3.0.22): a stated size below
	// the listed roster — zero included — floors to the
	// roster count in both parsers.
	assert.equal(parseGroupNode(groupNodeWithSize('0')).size, 2)
	assert.equal(parseGroupNode(groupNodeWithSize(undefined)).size, 2)
	assert.equal(parseCommunityNode(communityNodeWithSize('50')).size, 50)
	assert.equal(parseCommunityNode(communityNodeWithSize('0')).size, 2)
	assert.equal(parseCommunityNode(communityNodeWithSize(undefined)).size, 2)
})
