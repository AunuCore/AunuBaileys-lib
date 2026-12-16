// CommunitiesService regression tests: every community method's
// stanza shape and response parsing, plus the boundary guards.
// Fully offline, against a fake port. Each test fails if the
// service implementation is removed or reverted to a stub.

import assert from 'node:assert/strict'
import test from 'node:test'

import { CommunitiesService } from '../dist/esm/services/communities.js'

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

class FakeBus {
	constructor() {
		this.emitted = []
	}

	emit(event, payload) {
		this.emitted.push({ event, payload })
	}

	on() {
		return () => {}
	}
}

const COMMUNITY_JID = '120363000000000001@g.us'
const GROUP_JID = '120363000000000002@g.us'
const USER_JID = '6281234567890@s.whatsapp.net'

const communityNode = (attrs = {}, content = []) =>
	node('community', { id: '120363000000000001', subject: 'Test Community', creator: USER_JID, creation: '1700000000', size: '2', ...attrs }, content)

const participantNode = (jid, extra = {}) => node('participant', { jid, ...extra })

const hasCode = (code) => (error) => {
	assert.equal(error?.code, code)
	return true
}

// ---- stanza shapes ----------------------------------------------------------

test('communities: communityMetadata sends the interactive query and parses the reply', async () => {
	const port = new FakePort()
	port.responder = () => iqResult([communityNode({}, [participantNode(USER_JID, { type: 'admin' }), participantNode('6281234567891@s.whatsapp.net')])])
	const service = new CommunitiesService(port)
	const metadata = await service.communityMetadata(COMMUNITY_JID)
	assert.equal(port.queries.length, 1)
	const sent = port.queries[0]
	assert.equal(sent.tag, 'iq')
	assert.equal(sent.attrs.to, COMMUNITY_JID)
	assert.equal(sent.attrs.type, 'get')
	assert.equal(sent.attrs.xmlns, 'w:g2')
	assert.equal(sent.content.length, 1)
	assert.equal(sent.content[0].tag, 'query')
	assert.equal(sent.content[0].attrs.request, 'interactive')
	assert.equal(metadata.id, COMMUNITY_JID)
	assert.equal(metadata.subject, 'Test Community')
	assert.equal(metadata.participants.length, 2)
})

test('communities: communityCreate sends the recorded create shape and parses the group reply', async () => {
	const port = new FakePort()
	port.responder = () => iqResult([node('group', { id: '120363000000000009', subject: 'Fresh Community', creator: USER_JID }, [])])
	const service = new CommunitiesService(port)
	const created = await service.communityCreate('Fresh Community', 'a description body')
	assert.equal(port.queries.length, 1)
	const sent = port.queries[0]
	assert.equal(sent.attrs.to, 'g.us')
	assert.equal(sent.attrs.type, 'set')
	assert.equal(sent.attrs.xmlns, 'w:g2')
	const create = sent.content[0]
	assert.equal(create.tag, 'create')
	assert.equal(create.attrs.subject, 'Fresh Community')
	assert.equal(create.content.length, 4)
	const [description, parent, allowSub, generalChat] = create.content
	assert.equal(description.tag, 'description')
	assert.match(description.attrs.id, /^[0-9a-f]{12}$/)
	assert.equal(description.content.length, 1)
	assert.equal(description.content[0].tag, 'body')
	assert.equal(new TextDecoder().decode(description.content[0].content), 'a description body')
	assert.equal(parent.tag, 'parent')
	assert.equal(parent.attrs.default_membership_approval_mode, 'request_required')
	assert.equal(allowSub.tag, 'allow_non_admin_sub_group_creation')
	assert.equal(generalChat.tag, 'create_general_chat')
	assert.equal(created.id, '120363000000000009@g.us')
	assert.equal(created.subject, 'Fresh Community')
})

test('communities: communityCreateGroup sends participants plus linked_parent and a 20-hex key', async () => {
	const port = new FakePort()
	port.responder = () => iqResult([node('group', { id: '120363000000000010', subject: 'Sub Group' }, [])])
	const service = new CommunitiesService(port)
	const created = await service.communityCreateGroup('Sub Group', [USER_JID, '6281234567891@s.whatsapp.net'], COMMUNITY_JID)
	const sent = port.queries[0]
	assert.equal(sent.attrs.to, 'g.us')
	assert.equal(sent.attrs.type, 'set')
	const create = sent.content[0]
	assert.equal(create.tag, 'create')
	assert.equal(create.attrs.subject, 'Sub Group')
	assert.match(create.attrs.key, /^[0-9a-f]{20}$/)
	assert.equal(create.content.length, 3)
	assert.equal(create.content[0].tag, 'participant')
	assert.equal(create.content[0].attrs.jid, USER_JID)
	assert.equal(create.content[1].tag, 'participant')
	assert.equal(create.content[1].attrs.jid, '6281234567891@s.whatsapp.net')
	assert.equal(create.content[2].tag, 'linked_parent')
	assert.equal(create.content[2].attrs.jid, COMMUNITY_JID)
	assert.equal(created.id, '120363000000000010@g.us')
})

test('communities: communityLinkGroup sends the links/link stanza to the community', async () => {
	const port = new FakePort()
	port.responder = () => iqResult([])
	const service = new CommunitiesService(port)
	await service.communityLinkGroup(GROUP_JID, COMMUNITY_JID)
	const sent = port.queries[0]
	assert.equal(sent.attrs.to, COMMUNITY_JID)
	assert.equal(sent.attrs.type, 'set')
	assert.equal(sent.content.length, 1)
	assert.equal(sent.content[0].tag, 'links')
	assert.equal(sent.content[0].content.length, 1)
	assert.equal(sent.content[0].content[0].tag, 'link')
	assert.equal(sent.content[0].content[0].attrs.link_type, 'sub_group')
	assert.equal(sent.content[0].content[0].attrs.jid, GROUP_JID)
})

test('communities: communityAcceptInviteV4 sends the accept stanza and returns the sender jid', async () => {
	const port = new FakePort()
	port.responder = () => iqResult([], { from: COMMUNITY_JID })
	const service = new CommunitiesService(port)
	const from = await service.communityAcceptInviteV4(
		{ chat: USER_JID, id: 'MSG1', fromMe: false },
		{ groupJid: COMMUNITY_JID, inviteCode: 'AbC123', inviteExpiration: 1893456000 }
	)
	assert.equal(from, COMMUNITY_JID)
	const sent = port.queries[0]
	assert.equal(sent.attrs.to, COMMUNITY_JID)
	assert.equal(sent.attrs.type, 'set')
	assert.equal(sent.content.length, 1)
	assert.equal(sent.content[0].tag, 'accept')
	assert.equal(sent.content[0].attrs.code, 'AbC123')
	assert.equal(sent.content[0].attrs.expiration, '1893456000')
	assert.equal(sent.content[0].attrs.admin, USER_JID)
})

test('communities: communityToggleEphemeral sends ephemeral with expiration when positive', async () => {
	const port = new FakePort()
	port.responder = () => iqResult([])
	const service = new CommunitiesService(port)
	await service.communityToggleEphemeral(COMMUNITY_JID, 86400)
	const sent = port.queries[0]
	assert.equal(sent.attrs.to, COMMUNITY_JID)
	assert.equal(sent.attrs.type, 'set')
	assert.equal(sent.content[0].tag, 'ephemeral')
	assert.equal(sent.content[0].attrs.expiration, '86400')
})

test('communities: communityToggleEphemeral sends not_ephemeral when zero', async () => {
	const port = new FakePort()
	port.responder = () => iqResult([])
	const service = new CommunitiesService(port)
	await service.communityToggleEphemeral(COMMUNITY_JID, 0)
	const sent = port.queries[0]
	assert.equal(sent.content[0].tag, 'not_ephemeral')
})

test('communities: communityMemberAddMode sends the mode as string content', async () => {
	const port = new FakePort()
	port.responder = () => iqResult([])
	const service = new CommunitiesService(port)
	await service.communityMemberAddMode(COMMUNITY_JID, 'all_member_add')
	const sent = port.queries[0]
	assert.equal(sent.attrs.to, COMMUNITY_JID)
	assert.equal(sent.attrs.type, 'set')
	assert.equal(sent.content[0].tag, 'member_add_mode')
	assert.equal(sent.content[0].content, 'all_member_add')
})

// ---- response parsing ---------------------------------------------------------

test('communities: communityMetadata parses a full community node', async () => {
	const port = new FakePort()
	port.responder = () =>
		iqResult([
			communityNode({}, [
				participantNode(USER_JID, { type: 'superadmin', phone_number: USER_JID, lid: '628111@lid' }),
				participantNode('6281234567891@s.whatsapp.net'),
				node('announcement'),
				node('locked'),
				node('membership_approval_mode'),
				node('parent'),
				node('linked_parent', { jid: '120363000000000099@g.us' }),
				node('description', { id: 'desc12345678' }, [node('body', {}, new TextEncoder().encode('hello community'))]),
				node('ephemeral', { expiration: '604800' }),
				node('member_add_mode', {}, 'all_member_add'),
				node('addressing_mode', {}, 'lid')
			])
		])
	const service = new CommunitiesService(port)
	const metadata = await service.communityMetadata(COMMUNITY_JID)
	assert.equal(metadata.id, COMMUNITY_JID)
	assert.equal(metadata.subject, 'Test Community')
	assert.equal(metadata.owner, USER_JID)
	assert.equal(metadata.creation, 1700000000)
	assert.equal(metadata.size, 2)
	assert.equal(metadata.participants.length, 2)
	assert.equal(metadata.participants[0].id, USER_JID)
	assert.equal(metadata.participants[0].admin, 'superadmin')
	assert.equal(metadata.participants[0].phoneNumber, USER_JID)
	assert.equal(metadata.participants[0].lid, '628111@lid')
	assert.equal(metadata.announce, true)
	assert.equal(metadata.restrict, true)
	assert.equal(metadata.joinApprovalMode, true)
	assert.equal(metadata.isCommunity, true)
	assert.equal(metadata.linkedParent, '120363000000000099@g.us')
	assert.equal(metadata.description, 'hello community')
	assert.equal(metadata.descriptionId, 'desc12345678')
	assert.equal(metadata.ephemeralDuration, 604800)
	assert.equal(metadata.memberAddMode, 'all_member')
	assert.equal(metadata.addressingMode, 'lid')
})

test('communities: communityInviteCode returns the code from the invite reply', async () => {
	const port = new FakePort()
	port.responder = () => iqResult([node('invite', { code: 'XyZ789' })])
	const service = new CommunitiesService(port)
	assert.equal(await service.communityInviteCode(COMMUNITY_JID), 'XyZ789')
	const sent = port.queries[0]
	assert.equal(sent.attrs.type, 'get')
	assert.equal(sent.content[0].tag, 'invite')
})

test('communities: communityAcceptInvite returns the community jid from the reply', async () => {
	const port = new FakePort()
	port.responder = () => iqResult([node('community', { jid: COMMUNITY_JID })])
	const service = new CommunitiesService(port)
	assert.equal(await service.communityAcceptInvite('XyZ789'), COMMUNITY_JID)
	const sent = port.queries[0]
	assert.equal(sent.attrs.to, 'g.us')
	assert.equal(sent.attrs.type, 'set')
	assert.equal(sent.content[0].tag, 'invite')
	assert.equal(sent.content[0].attrs.code, 'XyZ789')
})

test('communities: communityRequestParticipantsUpdate maps outcomes including the error attribute', async () => {
	const port = new FakePort()
	port.responder = () =>
		iqResult([
			node('membership_requests_action', {}, [
				node('approve', {}, [participantNode(USER_JID), participantNode('6281234567891@s.whatsapp.net', { error: '403' })])
			])
		])
	const service = new CommunitiesService(port)
	const outcomes = await service.communityRequestParticipantsUpdate(COMMUNITY_JID, [USER_JID, '6281234567891@s.whatsapp.net'], 'approve')
	assert.deepEqual(outcomes, [
		{ jid: USER_JID, status: '200' },
		{ jid: '6281234567891@s.whatsapp.net', status: '403' }
	])
	const sent = port.queries[0]
	assert.equal(sent.attrs.type, 'set')
	assert.equal(sent.content[0].tag, 'membership_requests_action')
	assert.equal(sent.content[0].content[0].tag, 'approve')
	assert.equal(sent.content[0].content[0].content.length, 2)
})

test('communities: communityFetchLinkedGroups resolves the parent then lists sub_groups', async () => {
	const port = new FakePort()
	const parentJid = '120363000000000099@g.us'
	port.responder = (sent) => {
		const child = sent.content[0]
		if (child.tag === 'query') {
			return iqResult([
				node('group', { id: '120363000000000002', subject: 'Sub Group' }, [node('linked_parent', { jid: parentJid })])
			])
		}

		assert.equal(child.tag, 'sub_groups')
		assert.equal(sent.attrs.to, parentJid)
		return iqResult([
			node('sub_groups', {}, [
				node('group', { id: '120363000000000002', subject: 'Sub Group', creator: USER_JID, creation: '1700000001', size: '5' }),
				node('group', { id: '120363000000000003@g.us', subject: 'Other Sub' })
			])
		])
	}
	const service = new CommunitiesService(port)
	const result = await service.communityFetchLinkedGroups(GROUP_JID)
	assert.equal(port.queries.length, 2)
	assert.equal(result.communityJid, parentJid)
	assert.equal(result.isCommunity, false)
	assert.deepEqual(result.linkedGroups, [
		{ id: GROUP_JID, subject: 'Sub Group', creation: 1700000001, owner: USER_JID, size: 5 },
		{ id: '120363000000000003@g.us', subject: 'Other Sub' }
	])
})

test('communities: communityFetchAllParticipating parses the communities node and emits groups.update', async () => {
	const port = new FakePort()
	const bus = new FakeBus()
	port.responder = () =>
		iqResult([
			node('communities', {}, [
				communityNode({}, [node('parent')]),
				node('community', { subject: 'no id here' }),
				communityNode({ id: '120363000000000055', subject: 'Second' }, [])
			])
		])
	const service = new CommunitiesService(port, bus)
	const all = await service.communityFetchAllParticipating()
	assert.deepEqual(Object.keys(all).sort(), [COMMUNITY_JID, '120363000000000055@g.us'])
	assert.equal(all[COMMUNITY_JID].isCommunity, true)
	const sent = port.queries[0]
	assert.equal(sent.attrs.to, 'g.us')
	assert.equal(sent.attrs.type, 'get')
	assert.equal(sent.content[0].tag, 'participating')
	assert.deepEqual(
		sent.content[0].content.map((child) => child.tag),
		['participants', 'description']
	)
	// HB-865 addendum 5: the bulk also invalidates each refreshed
	// id so the group cache refetches instead of serving the
	// pre-read entry (the full records never merge).
	assert.equal(bus.emitted.length, 3)
	assert.equal(bus.emitted[0].event, 'groups.update')
	assert.equal(bus.emitted[0].payload.groups.length, 2)
	assert.deepEqual(
		bus.emitted.slice(1).map((entry) => [entry.event, entry.payload.id]),
		[
			['group-participants.update', COMMUNITY_JID],
			['group-participants.update', '120363000000000055@g.us']
		]
	)
})

// ---- guards -------------------------------------------------------------------

test('communities: empty jid is refused before any stanza is sent', async () => {
	const port = new FakePort()
	port.responder = () => iqResult([])
	const service = new CommunitiesService(port)
	await assert.rejects(service.communityMetadata(''), hasCode('service/invalid-request'))
	await assert.rejects(service.communityLeave(''), hasCode('service/invalid-request'))
	assert.equal(port.queries.length, 0)
})

test('communities: a bad participants action is refused', async () => {
	const port = new FakePort()
	port.responder = () => iqResult([])
	const service = new CommunitiesService(port)
	await assert.rejects(service.communityParticipantsUpdate(COMMUNITY_JID, [USER_JID], 'banish'), hasCode('service/invalid-request'))
	await assert.rejects(service.communityRequestParticipantsUpdate(COMMUNITY_JID, [USER_JID], 'maybe'), hasCode('service/invalid-request'))
	assert.equal(port.queries.length, 0)
})

test('communities: a bad setting is refused', async () => {
	const port = new FakePort()
	port.responder = () => iqResult([])
	const service = new CommunitiesService(port)
	await assert.rejects(service.communitySettingUpdate(COMMUNITY_JID, 'open'), hasCode('service/invalid-request'))
	assert.equal(port.queries.length, 0)
})

test('communities: bad member-add and join-approval modes are refused', async () => {
	const port = new FakePort()
	port.responder = () => iqResult([])
	const service = new CommunitiesService(port)
	await assert.rejects(service.communityMemberAddMode(COMMUNITY_JID, 'everyone'), hasCode('service/invalid-request'))
	await assert.rejects(service.communityJoinApprovalMode(COMMUNITY_JID, 'yes'), hasCode('service/invalid-request'))
	assert.equal(port.queries.length, 0)
})

test('communities: a null port is refused at construction', () => {
	assert.throws(() => new CommunitiesService(null), hasCode('service/invalid-request'))
})

// ---- missing payload nodes ------------------------------------------------------

test('communities: an invite reply without a code is a structured invalid-response error', async () => {
	const port = new FakePort()
	port.responder = () => iqResult([node('invite', {})])
	const service = new CommunitiesService(port)
	await assert.rejects(service.communityInviteCode(COMMUNITY_JID), hasCode('communities/invalid-response'))
})

test('communities: a metadata reply without a community node is a structured invalid-response error', async () => {
	const port = new FakePort()
	port.responder = () => iqResult([node('something_else', {})])
	const service = new CommunitiesService(port)
	await assert.rejects(service.communityMetadata(COMMUNITY_JID), hasCode('communities/invalid-response'))
})

test('communities: an accept-invite reply without a sender is a structured invalid-response error', async () => {
	const port = new FakePort()
	port.responder = () => iqResult([])
	const service = new CommunitiesService(port)
	await assert.rejects(
		service.communityAcceptInviteV4({ chat: USER_JID }, { groupJid: COMMUNITY_JID, inviteCode: 'AbC123' }),
		hasCode('communities/invalid-response')
	)
})
