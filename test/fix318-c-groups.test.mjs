// fix318-c-groups.test.mjs — 3.0.18 regression tests
// (groups/communities/chats cluster):
// - HB-1018 add. 14: whitespace residue across
//   groups/communities/notifications/chats — blank inbound
//   fields stored/emitted as facts, a blank linkedParent killed
//   communityFetchLinkedGroups, blank invite responses returned
//   as success, and identifiers carrying internal whitespace
//   departed verbatim. Blank inbound counts as absent, blank
//   invite answers are invalid responses, outbound identifiers
//   refuse whitespace anywhere (display text keeps trim-empty).
// - HB-865 add. 4: community mutators on the failure path (and
//   link/unlink even on success) never invalidated the group
//   metadata cache, so pre-write state was served forever.
// - HB-912 add. 3: the 7.776.000 ephemeral cap only held in the
//   cache merge and outbound toggle; parsers and notifications
//   accepted giant durations, so event and cache disagreed.
// Fully offline: fake ports only.

import assert from 'node:assert/strict'
import test from 'node:test'

import { ChatsService } from '../dist/esm/services/chats.js'
import { CommunitiesService, parseCommunityNode } from '../dist/esm/services/communities.js'
import { GroupsService, parseGroupNode } from '../dist/esm/services/groups.js'
import { NotificationsService } from '../dist/esm/services/notifications.js'

const hasCode = (code) => (err) => err && err.code === code
const GROUP = '120363000000000002@g.us'
const COMMUNITY = '120363000000000001@g.us'
const USER = '6281234567890@s.whatsapp.net'

const node = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) {
		built.content = content
	}

	return built
}
const iq = (content, attrs = {}) => node('iq', { type: 'result', ...attrs }, content)

// Dispatching bus: GroupsService cache listeners must really run.
const makeBus = () => {
	const events = []
	const listeners = new Map()
	return {
		events,
		emit(name, payload) {
			events.push([name, payload])
			for (const fn of listeners.get(name) ?? []) {
				fn(payload)
			}
		},
		on(name, fn) {
			if (!listeners.has(name)) {
				listeners.set(name, new Set())
			}

			listeners.get(name).add(fn)
			return () => listeners.get(name).delete(fn)
		}
	}
}

const makePort = (responder = () => iq([])) => {
	const port = {
		sent: [],
		queries: [],
		handlers: new Map(),
		sendNode(sent) {
			port.sent.push(sent)
		},
		async query(sent) {
			port.queries.push(sent)
			return responder(sent)
		},
		onNode(tag, fn) {
			port.handlers.set(tag, fn)
			return () => port.handlers.delete(tag)
		},
		state() {
			return 'open'
		},
		creds() {
			return undefined
		}
	}
	return port
}

const groupNode = (attrs = {}, children = []) =>
	node('group', { id: '120363000000000002', subject: 'Group', ...attrs }, children)
const communityNode = (attrs = {}, children = []) =>
	node('community', { id: '120363000000000001', subject: 'Community', ...attrs }, children)

// ---- HB-1018 add. 14: parser blank fields count as absent ----

test('HB-1018 add. 14: parseGroupNode/parseCommunityNode blank fields are absent, real values kept', () => {
	const blankChildren = [
		node('participant', { jid: USER, type: ' ', phone_number: ' ', lid: ' ' }),
		node('description', { id: ' ' }, [node('body', {}, ' ')]),
		node('linked_parent', { jid: ' ' })
	]
	const group = parseGroupNode(groupNode({ subject: ' ', creator: ' ' }, blankChildren))
	assert.equal(group.subject, '')
	assert.equal(group.owner, undefined)
	assert.equal(group.description, undefined)
	assert.equal(group.descriptionId, undefined)
	assert.equal(group.linkedParent, undefined)
	assert.deepEqual(group.participants, [{ id: USER }])

	const community = parseCommunityNode(
		communityNode({ subject: ' ', creator: ' ' }, [...blankChildren, node('addressing_mode', {}, ' ')])
	)
	assert.equal(community.subject, '')
	assert.equal(community.owner, undefined)
	assert.equal(community.description, undefined)
	assert.equal(community.descriptionId, undefined)
	assert.equal(community.linkedParent, undefined)
	assert.equal(community.addressingMode, undefined)
	assert.deepEqual(community.participants, [{ id: USER }])

	// controls: spaced display text and real identifiers survive
	const realChildren = [
		node('participant', { jid: USER, type: 'admin', phone_number: USER, lid: '628123@lid' }),
		node('description', { id: 'd1' }, [node('body', {}, 'Hello World')]),
		node('linked_parent', { jid: COMMUNITY })
	]
	const real = parseGroupNode(groupNode({ subject: 'Hello World', creator: USER }, realChildren))
	assert.equal(real.subject, 'Hello World')
	assert.equal(real.owner, USER)
	assert.equal(real.description, 'Hello World')
	assert.equal(real.descriptionId, 'd1')
	assert.equal(real.linkedParent, COMMUNITY)
	assert.deepEqual(real.participants, [{ id: USER, admin: 'admin', phoneNumber: USER, lid: '628123@lid' }])
})

test('HB-1018 add. 14: blank linkedParent does not kill communityFetchLinkedGroups', async () => {
	const rig = (children) => {
		const port = makePort((sent) =>
			sent.content[0].tag === 'query'
				? iq([groupNode({}, children)])
				: iq([node('sub_groups', {}, [node('group', { id: '120363000000000010', subject: ' ', creator: ' ' })])])
		)
		return { port, svc: new CommunitiesService(port, makeBus()) }
	}

	// blank linked parent counts as absent: the caller's own id is queried
	const blank = rig([node('linked_parent', { jid: ' ' })])
	const result = await blank.svc.communityFetchLinkedGroups(GROUP)
	assert.equal(result.communityJid, GROUP)
	assert.equal(blank.port.queries[1].attrs.to, GROUP)
	assert.deepEqual(result.linkedGroups, [{ id: '120363000000000010@g.us', subject: '' }])

	// control: a real linked parent still retargets the listing query
	const real = rig([node('linked_parent', { jid: COMMUNITY })])
	const realResult = await real.svc.communityFetchLinkedGroups(GROUP)
	assert.equal(realResult.communityJid, COMMUNITY)
	assert.equal(real.port.queries[1].attrs.to, COMMUNITY)
})

// ---- HB-1018 add. 14: blank invite responses are invalid ----

test('HB-1018 add. 14: blank invite code/jid/from responses throw invalid-response with recovery', async () => {
	const groups = (responder) => new GroupsService(makePort(responder), makeBus())
	const communities = (responder) => new CommunitiesService(makePort(responder), makeBus())
	const blankCode = () => iq([node('invite', { code: ' ' })])

	await assert.rejects(() => groups(blankCode).inviteCode(GROUP), hasCode('groups/invalid-response'))
	await assert.rejects(() => groups(blankCode).revokeInviteCode(GROUP), hasCode('groups/invalid-response'))
	await assert.rejects(() => communities(blankCode).communityInviteCode(COMMUNITY), hasCode('communities/invalid-response'))
	await assert.rejects(() => communities(blankCode).communityRevokeInvite(COMMUNITY), hasCode('communities/invalid-response'))

	// accept paths: the invite is spent, so the recovery route rides the error
	await assert.rejects(
		() => groups(() => iq([node('group', { jid: ' ' })])).acceptInvite('AbC123'),
		(err) => err.code === 'groups/invalid-response' && err.context?.recovery === 'fetchAllParticipating'
	)
	await assert.rejects(
		() => communities(() => iq([node('community', { jid: ' ' })])).communityAcceptInvite('AbC123'),
		(err) => err.code === 'communities/invalid-response' && err.context?.recovery === 'communityFetchAllParticipating'
	)
	await assert.rejects(
		() => groups(() => iq([node('group', { jid: ' ' })])).acceptInviteWithStatus('AbC123'),
		(err) => err.code === 'groups/invalid-response' && err.context?.recovery === 'fetchAllParticipating'
	)
	await assert.rejects(
		() => groups(() => iq([node('membership_approval_request', { jid: ' ' })])).acceptInviteWithStatus('AbC123'),
		hasCode('groups/invalid-response')
	)
	await assert.rejects(
		() =>
			communities(() => iq([], { from: ' ' })).communityAcceptInviteV4(
				{ chat: USER },
				{ groupJid: GROUP, inviteCode: 'AbC123' }
			),
		hasCode('communities/invalid-response')
	)

	// controls: real answers return; an absent jid in WithStatus stays joined
	assert.equal(await groups(() => iq([node('invite', { code: 'AbC123' })])).inviteCode(GROUP), 'AbC123')
	assert.equal(await groups(() => iq([node('group', { jid: GROUP })])).acceptInvite('AbC123'), GROUP)
	assert.deepEqual(await groups(() => iq([node('group', {})])).acceptInviteWithStatus('AbC123'), { status: 'joined' })
	assert.deepEqual(await groups(() => iq([node('group', { jid: GROUP })])).acceptInviteWithStatus('AbC123'), {
		status: 'joined',
		jid: GROUP
	})
})

// ---- HB-1018 add. 14: outbound identifiers refuse whitespace anywhere ----

test('HB-1018 add. 14: outbound whitespace-carrying identifiers refused, nothing departs', async () => {
	const groupPort = makePort()
	const groups = new GroupsService(groupPort, makeBus())
	const communityPort = makePort()
	const communities = new CommunitiesService(communityPort, makeBus())
	const patches = []
	const chats = new ChatsService(makePort(), makeBus(), {
		async applyPatch(spec) {
			patches.push(spec)
		}
	})

	for (const call of [
		() => groups.createGroup('Hello World', ['6281 @s.whatsapp.net']),
		() => groups.participantsUpdate(GROUP, [' '], 'add'),
		() => groups.participantsUpdate(GROUP, ['6281 @s.whatsapp.net'], 'add'),
		() => groups.acceptInvite('AbC 123'),
		() => communities.communityParticipantsUpdate(COMMUNITY, ['6281 @s.whatsapp.net'], 'add'),
		() => communities.communityCreateGroup('Sub Group', [' '], COMMUNITY),
		() => communities.communityAcceptInvite('AbC 123'),
		() => communities.communityRevokeInviteV4(COMMUNITY, '6281 @s.whatsapp.net'),
		() => communities.communityLinkGroup('120363 000000000002', COMMUNITY),
		() => chats.chatModify('6281 @s.whatsapp.net', { archive: true }),
		() => chats.addToFavorites([' ']),
		() => chats.addToFavorites(['6281 @s.whatsapp.net'])
	]) {
		await assert.rejects(call, hasCode('service/invalid-request'))
	}
	assert.equal(groupPort.queries.length, 0)
	assert.equal(communityPort.queries.length, 0)
	assert.equal(patches.length, 0)

	// controls: spaced display subjects and clean identifiers still depart
	const okPort = makePort(() => iq([groupNode()]))
	await new GroupsService(okPort, makeBus()).createGroup('Hello World', [USER])
	assert.equal(okPort.queries.length, 1)
	await chats.chatModify(USER, { archive: true })
	assert.equal(patches.length, 1)
})

// ---- HB-1018 add. 14: notifications blank residue ----

test('HB-1018 add. 14: notifications blank actor/description/picture/newsletter fields emit no ghost', async () => {
	const bus = makeBus()
	const port = makePort()
	const svc = new NotificationsService(port, bus)
	svc.start()
	const fire = async (sent) => {
		port.handlers.get('notification')(sent)
		await new Promise((resolve) => setImmediate(resolve))
	}

	// blank actor fields do not ride the event; blank description emits nothing
	// (a blank participant itself already fails the sender guard outright)
	await fire(
		node('notification', { from: GROUP, id: 'n1', type: 'w:gp2', participant: USER, participant_pn: ' ', participant_username: ' ' }, [
			node('announcement'),
			node('description', {}, [node('body', {}, ' ')])
		])
	)
	assert.deepEqual(bus.events, [['groups.update', { groups: [{ id: GROUP, announce: true, author: USER }] }]])
	await fire(
		node('notification', { from: GROUP, id: 'n1b', type: 'w:gp2', participant: ' ' }, [node('announcement')])
	)
	assert.equal(bus.events.length, 1)

	// blank picture id: contacts.update only, no bare groups.update
	await fire(node('notification', { from: GROUP, id: 'n2', type: 'picture' }, [node('set', { id: ' ' })]))
	assert.deepEqual(bus.events.at(-1), ['contacts.update', { contacts: [{ id: GROUP, imgUrl: 'changed' }] }])
	assert.equal(bus.events.filter(([name]) => name === 'groups.update').length, 1)

	// blank newsletter participant fields + blank settings: no emits at all
	await fire(
		node('notification', { from: '123@newsletter', id: 'n3', type: 'newsletter', participant: ' ' }, [
			node('participant', { action: ' ', jid: ' ', role: ' ' }),
			node('update', {}, [node('settings', {}, [node('name', {}, ' '), node('description', {}, ' ')])])
		])
	)
	assert.equal(bus.events.length, 2)

	// controls: real actor/description/picture/participant/settings still flow
	await fire(
		node('notification', { from: GROUP, id: 'n4', type: 'w:gp2', participant: USER }, [
			node('description', {}, [node('body', {}, 'Hello World')])
		])
	)
	assert.deepEqual(bus.events.at(-1), [
		'groups.update',
		{ groups: [{ id: GROUP, description: 'Hello World', author: USER }] }
	])
	await fire(node('notification', { from: GROUP, id: 'n5', type: 'picture' }, [node('set', { id: 'p1' })]))
	assert.deepEqual(bus.events.at(-1), ['groups.update', { groups: [{ id: GROUP, pictureId: 'p1' }] }])
	await fire(
		node('notification', { from: '123@newsletter', id: 'n6', type: 'newsletter', participant: USER }, [
			node('participant', { action: 'promote', jid: USER, role: 'admin' }),
			node('update', {}, [node('settings', {}, [node('name', {}, 'News Room')])])
		])
	)
	assert.ok(bus.events.some(([name, payload]) => name === 'newsletter-participants.update' && payload.user === USER))
	assert.ok(
		bus.events.some(
			([name, payload]) => name === 'newsletter-settings.update' && payload.settings.name === 'News Room'
		)
	)
	svc.dispose()
})

// ---- HB-865 add. 4: community mutators invalidate the group cache ----

const cacheRig = () => {
	const state = { failWrites: false, reads: 0 }
	const port = makePort((sent) => {
		const child = sent.content[0]
		if (child.tag === 'query') {
			state.reads += 1
			// both payload shapes: group reads and community reads share the rig
			const bare = sent.attrs.to.split('@')[0]
			return iq([groupNode({ id: bare }), communityNode({ id: bare })])
		}
		if (state.failWrites) {
			throw new Error('response lost after apply')
		}

		if (child.tag === 'membership_requests_action') {
			return iq([node('membership_requests_action', {}, [node('approve', {}, [node('participant', { jid: USER })])])])
		}
		if (['add', 'remove', 'promote', 'demote'].includes(child.tag)) {
			return iq([node(child.tag, {}, [node('participant', { jid: USER })])])
		}

		return iq([])
	})
	const bus = makeBus()
	return {
		state,
		port,
		bus,
		groups: new GroupsService(port, bus),
		communities: new CommunitiesService(port, bus)
	}
}

test('HB-865 add. 4: link/unlink success invalidates both cached ids', async () => {
	const { state, groups, communities } = cacheRig()
	await groups.getGroupMetadata(GROUP)
	await groups.getGroupMetadata(COMMUNITY)
	assert.equal(state.reads, 2)
	await groups.getGroupMetadata(GROUP)
	assert.equal(state.reads, 2, 'cached read must not refetch')

	await communities.communityLinkGroup(GROUP, COMMUNITY)
	await groups.getGroupMetadata(GROUP)
	await groups.getGroupMetadata(COMMUNITY)
	assert.equal(state.reads, 4, 'link must invalidate both ids')

	await communities.communityUnlinkGroup(GROUP, COMMUNITY)
	await groups.getGroupMetadata(GROUP)
	await groups.getGroupMetadata(COMMUNITY)
	assert.equal(state.reads, 6, 'unlink must invalidate both ids')
})

test('HB-865 add. 4: failed community mutators invalidate the cached metadata', async () => {
	const mutators = [
		(svc) => svc.communityLeave(GROUP),
		(svc) => svc.communityUpdateSubject(GROUP, 'New Subject'),
		(svc) => svc.communityRequestParticipantsUpdate(GROUP, [USER], 'approve'),
		(svc) => svc.communityParticipantsUpdate(GROUP, [USER], 'add'),
		(svc) => svc.communityUpdateDescription(GROUP, 'New Description'),
		(svc) => svc.communityToggleEphemeral(GROUP, 86400),
		(svc) => svc.communitySettingUpdate(GROUP, 'announcement'),
		(svc) => svc.communityMemberAddMode(GROUP, 'all_member_add'),
		(svc) => svc.communityJoinApprovalMode(GROUP, 'on'),
		(svc) => svc.communityLinkGroup(GROUP, COMMUNITY),
		(svc) => svc.communityUnlinkGroup(GROUP, COMMUNITY)
	]
	for (const mutate of mutators) {
		const { state, groups, communities } = cacheRig()
		await groups.getGroupMetadata(GROUP)
		assert.equal(state.reads, 1)
		state.failWrites = true
		await assert.rejects(() => mutate(communities), /response lost after apply/)
		state.failWrites = false
		const readsBeforeRefetch = state.reads
		await groups.getGroupMetadata(GROUP)
		assert.equal(state.reads, readsBeforeRefetch + 1, 'failed mutator must invalidate so the next read refetches')
		await groups.getGroupMetadata(GROUP)
		assert.equal(state.reads, readsBeforeRefetch + 1, 'refetched entry is cached again')
	}

	// control: a successful scalar mutator still merges (no stale value served)
	const { state, groups, communities } = cacheRig()
	await groups.getGroupMetadata(GROUP)
	await communities.communityUpdateSubject(GROUP, 'New Subject')
	const merged = await groups.getGroupMetadata(GROUP)
	assert.equal(merged.subject, 'New Subject')
	assert.equal(state.reads, 1)
})

// ---- HB-912 add. 3: ephemeral cap on every inbound surface ----

test('HB-912 add. 3: parsers omit over-cap ephemeral durations, cap value kept', () => {
	const over = [node('ephemeral', { expiration: '99999999' })]
	assert.equal(parseGroupNode(groupNode({}, over)).ephemeralDuration, undefined)
	assert.equal(parseCommunityNode(communityNode({}, over)).ephemeralDuration, undefined)

	const atCap = [node('ephemeral', { expiration: '7776000' })]
	assert.equal(parseGroupNode(groupNode({}, atCap)).ephemeralDuration, 7776000)
	assert.equal(parseCommunityNode(communityNode({}, atCap)).ephemeralDuration, 7776000)
	assert.equal(parseGroupNode(groupNode({}, [node('ephemeral', { expiration: '86400' })])).ephemeralDuration, 86400)
})

test('HB-912 add. 3: notifications refuse over-cap ephemeral/disappearing durations', async () => {
	const bus = makeBus()
	const port = makePort()
	const disappearing = []
	const svc = new NotificationsService(port, bus, {
		onDisappearingMode: (duration, t) => disappearing.push([duration, t])
	})
	svc.start()
	const fire = async (sent) => {
		port.handlers.get('notification')(sent)
		await new Promise((resolve) => setImmediate(resolve))
	}

	await fire(
		node('notification', { from: GROUP, id: 'e1', type: 'w:gp2', participant: USER }, [
			node('ephemeral', { expiration: '99999999' })
		])
	)
	assert.equal(bus.events.length, 0)

	await fire(
		node('notification', { from: '@s.whatsapp.net', id: 'e2', type: 'account_sync' }, [
			node('disappearing_mode', { duration: '99999999', t: '1700000000' })
		])
	)
	assert.equal(bus.events.length, 0)
	assert.deepEqual(disappearing, [])

	// controls: the cap value itself emits/calls back on both surfaces
	await fire(
		node('notification', { from: GROUP, id: 'e3', type: 'w:gp2', participant: USER }, [
			node('ephemeral', { expiration: '7776000' })
		])
	)
	assert.deepEqual(bus.events.at(-1), [
		'groups.update',
		{ groups: [{ id: GROUP, ephemeralDuration: 7776000, author: USER }] }
	])
	await fire(
		node('notification', { from: '@s.whatsapp.net', id: 'e4', type: 'account_sync' }, [
			node('disappearing_mode', { duration: '7776000', t: '1700000000' })
		])
	)
	assert.deepEqual(disappearing, [[7776000, 1700000000]])
	svc.dispose()
})
