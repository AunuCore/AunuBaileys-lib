// fix314-e3-groups.test.mjs — Batch E3 regression tests for
// release 3.0.14 (heartbeat run-2550):
// - HB-1007 add. 1: response identity was unverified at the
//   community/newsletter mirrors of HB-1007 — communityMetadata
//   and fetchGroupMetadata/linked-groups accepted another id,
//   unrequested community participant outcomes were emitted as
//   applied, and getNewsletterMetadata accepted another channel
//   and stopped the query-id rotation.
// - HB-1004 add. 49: live aliases at focus-4 sites —
//   buildDirectChatThemeContent returned the validated input
//   itself, the parsed group encryption key aliased the wire
//   node's bytes, and the createGroup emit object was the return
//   object (same pattern at communityMetadata / communityCreate /
//   communityCreateGroup and both fetchAllParticipating).
// Fully offline, against fake SessionPorts.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { KernelError } from '../dist/esm/kernel/errors.js'
import { ChatsService } from '../dist/esm/services/chats.js'
import { CommunitiesService } from '../dist/esm/services/communities.js'
import { GroupsService, parseGroupNode } from '../dist/esm/services/groups.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { NewsletterService } from '../dist/esm/services/newsletter.js'

const hasCode = (code) => (err) => err instanceof KernelError && err.code === code

const node = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) {
		built.content = content
	}

	return built
}

const iqResult = (content, attrs = {}) => node('iq', { type: 'result', ...attrs }, content)

class FakePort {
	constructor(responder) {
		this.queries = []
		this.responder = responder
		this.me = { id: '628111@s.whatsapp.net', name: 'Tester' }
	}

	sendNode() {}

	async query(queriedNode) {
		this.queries.push(queriedNode)
		return this.responder(queriedNode, this.queries.length)
	}

	onNode() {
		return () => {}
	}

	state() {
		return 'registered'
	}
}

const childTag = (queriedNode) => queriedNode.content?.[0]?.tag

// ---- HB-1007 add. 1 -----------------------------------------------------------

test('HB-1007 add. 1: communityMetadata rejects a response naming another community, without emitting', async () => {
	const bus = new TypedBus()
	const events = []
	bus.on('groups.upsert', (payload) => events.push(payload))
	const port = new FakePort(() => iqResult([node('community', { id: '999', subject: 'Other' }, [])]))
	const communities = new CommunitiesService(port, bus)
	await assert.rejects(communities.communityMetadata('111@g.us'), hasCode('communities/invalid-response'))
	assert.equal(events.length, 0)
	// Control: a matching id (bare request form) resolves and emits.
	const okPort = new FakePort(() => iqResult([node('community', { id: '111', subject: 'Mine' }, [])]))
	const ok = new CommunitiesService(okPort, bus)
	const metadata = await ok.communityMetadata('111')
	assert.equal(metadata.id, '111@g.us')
	assert.equal(events.length, 1)
})

test('HB-1007 add. 1: linked-groups never retargets the second query from an unverified group response', async () => {
	const port = new FakePort((queriedNode) =>
		childTag(queriedNode) === 'query'
			? iqResult([node('group', { id: '999', subject: 'X' }, [node('linked_parent', { jid: '888@g.us' })])])
			: iqResult([node('sub_groups', {}, [node('group', { id: '333', subject: 'Sub' })])])
	)
	const communities = new CommunitiesService(port, new TypedBus())
	await assert.rejects(communities.communityFetchLinkedGroups('111@g.us'), hasCode('communities/invalid-response'))
	assert.equal(port.queries.length, 1)
	// Control: a matching group response still follows its linked parent.
	const okPort = new FakePort((queriedNode) =>
		childTag(queriedNode) === 'query'
			? iqResult([node('group', { id: '111', subject: 'X' }, [node('linked_parent', { jid: '222@g.us' })])])
			: iqResult([node('sub_groups', {}, [node('group', { id: '333', subject: 'Sub' })])])
	)
	const ok = new CommunitiesService(okPort, new TypedBus())
	const result = await ok.communityFetchLinkedGroups('111@g.us')
	assert.equal(result.communityJid, '222@g.us')
	assert.deepEqual(
		result.linkedGroups.map((group) => group.id),
		['333@g.us']
	)
	assert.equal(okPort.queries[1].attrs.to, '222@g.us')
})

test('HB-1007 add. 1: community participant outcomes are filtered to the requested batch', async () => {
	const bus = new TypedBus()
	const events = []
	bus.on('group-participants.update', (payload) => events.push(payload))
	const entries = [node('participant', { jid: '6286289@s.whatsapp.net' }), node('participant', { jid: '6281281@s.whatsapp.net', error: '403' })]
	const port = new FakePort(() => iqResult([node('add', {}, entries)]))
	const communities = new CommunitiesService(port, bus)
	const outcomes = await communities.communityParticipantsUpdate('111@g.us', ['6281281@s.whatsapp.net'], 'add')
	assert.deepEqual(outcomes, [{ jid: '6281281@s.whatsapp.net', status: '403' }])
	assert.equal(events.length, 0)
	// Control: a requested applied outcome is returned and emitted.
	const okPort = new FakePort(() => iqResult([node('add', {}, [node('participant', { jid: '6281281@s.whatsapp.net' })])]))
	const ok = new CommunitiesService(okPort, bus)
	assert.deepEqual(await ok.communityParticipantsUpdate('111@g.us', ['6281281@s.whatsapp.net'], 'add'), [
		{ jid: '6281281@s.whatsapp.net', status: '200' }
	])
	assert.deepEqual(events[0].participants, ['6281281@s.whatsapp.net'])
})

test('HB-1007 add. 1: community request-participant outcomes are filtered to the requested batch', async () => {
	const bus = new TypedBus()
	const events = []
	bus.on('group-participants.update', (payload) => events.push(payload))
	const port = new FakePort(() =>
		iqResult([
			node('membership_requests_action', {}, [
				node('approve', {}, [
					node('participant', { jid: '6286289@s.whatsapp.net' }),
					node('participant', { jid: '6281281@s.whatsapp.net', error: '403' })
				])
			])
		])
	)
	const communities = new CommunitiesService(port, bus)
	const outcomes = await communities.communityRequestParticipantsUpdate('111@g.us', ['6281281@s.whatsapp.net'], 'approve')
	assert.deepEqual(outcomes, [{ jid: '6281281@s.whatsapp.net', status: '403' }])
	assert.equal(events.length, 0)
})

const newsletterAnswer = (id) =>
	iqResult([
		node(
			'result',
			{},
			new TextEncoder().encode(JSON.stringify({ data: { xwa2_newsletter: { id, name: 'Channel' } } }))
		)
	])

test('HB-1007 add. 1: getNewsletterMetadata treats another channel as a failed parse and keeps rotating', async () => {
	// First query id answers with another channel; the rotation
	// must continue and accept the matching answer.
	const port = new FakePort((_queriedNode, count) => newsletterAnswer(count === 1 ? '999@newsletter' : '111@newsletter'))
	const newsletter = new NewsletterService(port, new TypedBus())
	const metadata = await newsletter.getNewsletterMetadata('111@newsletter')
	assert.equal(metadata.id, '111@newsletter')
	assert.equal(port.queries.length, 2)
	// Every id answering with another channel rejects after the
	// full rotation instead of returning the wrong channel.
	const badPort = new FakePort(() => newsletterAnswer('999@newsletter'))
	const bad = new NewsletterService(badPort, new TypedBus())
	await assert.rejects(bad.getNewsletterMetadata('111@newsletter'), hasCode('service/invalid-response'))
	assert.equal(badPort.queries.length, 3)
	// Control: a matching first answer stops the rotation at once.
	const okPort = new FakePort(() => newsletterAnswer('111@newsletter'))
	const ok = new NewsletterService(okPort, new TypedBus())
	assert.equal((await ok.getNewsletterMetadata('111@newsletter')).id, '111@newsletter')
	assert.equal(okPort.queries.length, 1)
})

// ---- HB-1004 add. 49 ----------------------------------------------------------

test('HB-1004 add. 49: buildDirectChatThemeContent returns a snapshot, not the validated input', () => {
	const chats = new ChatsService(new FakePort(() => iqResult([])))
	// Control: a plain invalid theme is still refused at build.
	assert.throws(() => chats.buildDirectChatThemeContent({ wallpaper: { kind: 'bogus' } }), hasCode('content/invalid-chat-theme'))
	const mediaKey = new Uint8Array(32)
	mediaKey[0] = 1
	const input = {
		colorSchemeId: 'blue',
		wallpaper: { kind: 'customImage', directPath: '/x', mediaKey, fileEncSha256: new Uint8Array(32), fileSha256: new Uint8Array(32) }
	}
	const content = chats.buildDirectChatThemeContent(input)
	assert.notEqual(content.chatTheme, input)
	assert.notEqual(content.chatTheme.wallpaper, input.wallpaper)
	assert.notEqual(content.chatTheme.wallpaper.mediaKey, mediaKey)
	input.wallpaper.kind = 'bogus'
	input.colorSchemeId = 'red'
	mediaKey[0] = 99
	assert.equal(content.chatTheme.wallpaper.kind, 'customImage')
	assert.equal(content.chatTheme.colorSchemeId, 'blue')
	assert.equal(content.chatTheme.wallpaper.mediaKey[0], 1)
	// The snapshot still builds after the input was mutated.
	buildMessageProto(content)
})

test('HB-1004 add. 49: the parsed group encryption key does not alias the wire node bytes', () => {
	const keyBytes = new Uint8Array([1, 2, 3])
	const group = node('group', { id: '111', subject: 'G' }, [
		node('encryption_keys', {}, [node('group_encryption_key', { key_id: '7', key_update_time: '9' }, keyBytes)])
	])
	const metadata = parseGroupNode(group)
	assert.notEqual(metadata.encryptionKeys.groupEncryptionKey.key, keyBytes)
	metadata.encryptionKeys.groupEncryptionKey.key[0] = 99
	assert.equal(keyBytes[0], 1)
	assert.equal(parseGroupNode(group).encryptionKeys.groupEncryptionKey.key[0], 1)
})

const poisonUpsert = (bus) => {
	bus.on('groups.upsert', (payload) => {
		payload.groups[0].subject = 'POISON'
		payload.groups[0].participants.push({ id: 'evil@s.whatsapp.net' })
	})
}

test('HB-1004 add. 49: a createGroup listener cannot poison the returned metadata', async () => {
	const bus = new TypedBus()
	poisonUpsert(bus)
	const port = new FakePort(() =>
		iqResult([node('group', { id: '111', subject: 'Orig' }, [node('participant', { jid: '6281281@s.whatsapp.net' })])])
	)
	const groups = new GroupsService(port, bus)
	const metadata = await groups.createGroup('Orig', ['6281281@s.whatsapp.net'])
	assert.equal(metadata.subject, 'Orig')
	assert.equal(metadata.participants.length, 1)
	const cached = await groups.getGroupMetadata('111@g.us')
	assert.equal(cached.subject, 'Orig')
	assert.equal(cached.participants.length, 1)
	groups.dispose()
})

test('HB-1004 add. 49: communityMetadata / communityCreate / communityCreateGroup listeners cannot poison returns', async () => {
	const bus = new TypedBus()
	poisonUpsert(bus)
	const metaPort = new FakePort(() =>
		iqResult([node('community', { id: '111', subject: 'Orig' }, [node('participant', { jid: '6281281@s.whatsapp.net' })])])
	)
	const communities = new CommunitiesService(metaPort, bus)
	const metadata = await communities.communityMetadata('111@g.us')
	assert.equal(metadata.subject, 'Orig')
	assert.equal(metadata.participants.length, 1)

	const createPort = new FakePort(() =>
		iqResult([node('group', { id: '111', subject: 'Orig' }, [node('participant', { jid: '6281281@s.whatsapp.net' })])])
	)
	const created = await new CommunitiesService(createPort, bus).communityCreate('Orig')
	assert.equal(created.subject, 'Orig')
	assert.equal(created.participants.length, 1)

	const subPort = new FakePort(() =>
		iqResult([node('group', { id: '111', subject: 'Orig' }, [node('participant', { jid: '6281281@s.whatsapp.net' })])])
	)
	const sub = await new CommunitiesService(subPort, bus).communityCreateGroup('Orig', ['6281281@s.whatsapp.net'], '222@g.us')
	assert.equal(sub.subject, 'Orig')
	assert.equal(sub.participants.length, 1)
})

test('HB-1004 add. 49: fetchAllParticipating listeners cannot poison the returned records', async () => {
	const bus = new TypedBus()
	bus.on('groups.update', (payload) => {
		for (const group of payload.groups) {
			group.subject = 'POISON'
			group.participants.push({ id: 'evil@s.whatsapp.net' })
		}
	})
	const port = new FakePort(() =>
		iqResult([node('groups', {}, [node('group', { id: '111', subject: 'Orig' }, [node('participant', { jid: '6281281@s.whatsapp.net' })])])])
	)
	const groups = new GroupsService(port, bus)
	const data = await groups.fetchAllParticipating()
	assert.equal(data['111@g.us'].subject, 'Orig')
	assert.equal(data['111@g.us'].participants.length, 1)
	const cached = await groups.getGroupMetadata('111@g.us')
	assert.equal(cached.subject, 'Orig')
	assert.equal(cached.participants.length, 1)
	groups.dispose()
})

test('HB-1004 add. 49: communityFetchAllParticipating listeners cannot poison the returned records', async () => {
	const bus = new TypedBus()
	bus.on('groups.update', (payload) => {
		for (const group of payload.groups) {
			group.subject = 'POISON'
			group.participants.push({ id: 'evil@s.whatsapp.net' })
		}
	})
	const port = new FakePort(() =>
		iqResult([
			node('communities', {}, [
				node('community', { id: '111', subject: 'Orig' }, [node('participant', { jid: '6281281@s.whatsapp.net' })])
			])
		])
	)
	const communities = new CommunitiesService(port, bus)
	const data = await communities.communityFetchAllParticipating()
	assert.equal(data['111@g.us'].subject, 'Orig')
	assert.equal(data['111@g.us'].participants.length, 1)
})
