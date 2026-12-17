// fix327-c3-linked-selflink-ephemeral — batch 3.0.27
// items 74, 76, 77:
//   item 74 (HB-795 addendum 66): the linked-groups
//     dedupe was first-copy-wins per id, so a sparse
//     first entry swallowed the rich fields a second
//     entry of the same id stated.
//   item 76 (HB-865 addendum 8): communityLinkGroup
//     and communityUnlinkGroup accepted a group linking
//     to itself and sent the impossible relation.
//   item 77 (HB-897 addendum 12): the metadata parsers
//     ignored <not_ephemeral/>, so ephemeral-off read
//     as unstated while <ephemeral expiration="0"/>
//     read as 0.
// Trials fail without the fixes.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { KernelError } from '../dist/esm/kernel/errors.js'
import { CommunitiesService, parseCommunityNode } from '../dist/esm/services/communities.js'
import { parseGroupNode } from '../dist/esm/services/groups.js'

const ACTOR = '628111@s.whatsapp.net'
const COMMUNITY = '120363000000000009@g.us'
const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })
const iq = (content = []) => node('iq', { type: 'result' }, content)

class FakeQueryPort {
	constructor(handler) {
		this.handler = handler
		this.queries = []
	}

	async query(queried) {
		this.queries.push(queried)
		return this.handler(queried, this.queries.length)
	}

	onNode() {
		return () => {}
	}

	sendNode() {}

	creds() {
		return { me: { id: '628999@s.whatsapp.net' } }
	}
}

const childTag = (queried) => queried?.content?.[0]?.tag
const structured = (code) => (error) => error instanceof KernelError && error.code === code

test('item 74: a sparse first linked entry is completed by its rich twin', async () => {
	const port = new FakeQueryPort((queried) => {
		if (childTag(queried) === 'query') {
			return iq([node('group', { id: COMMUNITY, subject: 'C', creator: ACTOR, creation: '1700000000' }, [node('participant', { jid: ACTOR })])])
		}

		return iq([
			node('sub_groups', {}, [
				node('group', { id: '555@g.us' }),
				node('group', { id: '555@g.us', subject: 'Rich Group', creation: '1700000000', size: '42', creator: ACTOR })
			])
		])
	})
	const service = new CommunitiesService(port, new TypedBus())
	const result = await service.communityFetchLinkedGroups(COMMUNITY)
	assert.equal(result.linkedGroups.length, 1)
	assert.equal(result.linkedGroups[0].subject, 'Rich Group')
	assert.equal(result.linkedGroups[0].creation, 1700000000)
	assert.equal(result.linkedGroups[0].size, 42)
	assert.equal(result.linkedGroups[0].owner, ACTOR)
	service.dispose()
})

test('item 74 control: the first stated field still wins per field', async () => {
	const port = new FakeQueryPort((queried) => {
		if (childTag(queried) === 'query') {
			return iq([node('group', { id: COMMUNITY, subject: 'C', creator: ACTOR, creation: '1700000000' }, [node('participant', { jid: ACTOR })])])
		}

		return iq([
			node('sub_groups', {}, [
				node('group', { id: '555@g.us', subject: 'First', size: '7' }),
				node('group', { id: '555@g.us', subject: 'Second', size: '42', creation: '1700000000' })
			])
		])
	})
	const service = new CommunitiesService(port, new TypedBus())
	const result = await service.communityFetchLinkedGroups(COMMUNITY)
	assert.equal(result.linkedGroups.length, 1)
	assert.equal(result.linkedGroups[0].subject, 'First')
	assert.equal(result.linkedGroups[0].size, 7)
	assert.equal(result.linkedGroups[0].creation, 1700000000, 'a field only the twin states still completes')
	service.dispose()
})

test('item 76: linking a group to itself refuses before any query', async () => {
	const port = new FakeQueryPort(() => iq([]))
	const service = new CommunitiesService(port, new TypedBus())
	await assert.rejects(service.communityLinkGroup('123@g.us', '123@g.us'), structured('service/invalid-request'))
	await assert.rejects(service.communityLinkGroup('123', '123@g.us'), structured('service/invalid-request'))
	await assert.rejects(service.communityUnlinkGroup('123@g.us', '123'), structured('service/invalid-request'))
	assert.equal(port.queries.length, 0)
	service.dispose()
})

test('item 76 control: distinct ids still link', async () => {
	const port = new FakeQueryPort(() => iq([]))
	const service = new CommunitiesService(port, new TypedBus())
	await service.communityLinkGroup('123@g.us', '456@g.us')
	assert.equal(port.queries.length, 1)
	service.dispose()
})

test('item 77: not_ephemeral states ephemeralDuration 0 in both parsers', () => {
	const group = node('group', { id: '111@g.us', subject: 'S', creator: ACTOR, creation: '1700000000' }, [
		node('participant', { jid: ACTOR }),
		node('not_ephemeral')
	])
	assert.equal(parseGroupNode(group).ephemeralDuration, 0)
	const community = node('community', { id: '222@g.us', subject: 'C', creator: ACTOR, creation: '1700000000' }, [
		node('participant', { jid: ACTOR }),
		node('not_ephemeral')
	])
	assert.equal(parseCommunityNode(community).ephemeralDuration, 0)
})

test('item 77 controls: stated durations and first-stated order hold', () => {
	const withChildren = (children) =>
		node('group', { id: '111@g.us', subject: 'S', creator: ACTOR, creation: '1700000000' }, [node('participant', { jid: ACTOR }), ...children])
	assert.equal(parseGroupNode(withChildren([node('ephemeral', { expiration: '86400' })])).ephemeralDuration, 86400)
	assert.equal(parseGroupNode(withChildren([node('ephemeral', { expiration: '0' })])).ephemeralDuration, 0)
	assert.equal(
		parseGroupNode(withChildren([node('ephemeral', { expiration: '86400' }), node('not_ephemeral')])).ephemeralDuration,
		86400,
		'the first stated setting wins'
	)
	assert.equal(
		parseGroupNode(withChildren([node('ephemeral', { expiration: 'garbage' }), node('not_ephemeral')])).ephemeralDuration,
		0,
		'a garbage expiration states nothing; not_ephemeral still states off'
	)
})
