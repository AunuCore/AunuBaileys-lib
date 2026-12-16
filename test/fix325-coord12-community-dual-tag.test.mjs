// fix325-coord12-community-dual-tag.test.mjs — batch 3.0.25
// COORD12 item 372 (HB-609 addendum 100): the identical
// interactive metadata query was parsed by two tag-exclusive
// parsers — communityMetadata accepted only <community>,
// fetchLinkedGroups only <group> — so on a single-shape server
// one method always refused invalid-response. Both parsers now
// try both tags under the same identity binding.

import assert from 'node:assert/strict'
import test from 'node:test'

import { CommunitiesService } from '../dist/esm/services/communities.js'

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

const serviceWith = (responder) => {
	const port = new FakePort()
	port.responder = responder
	return { port, service: new CommunitiesService(port) }
}

test('item 372: communityMetadata accepts the <group> answer shape', async () => {
	const { service } = serviceWith(() =>
		iqResult([node('group', { id: '120363000000000001', subject: 'Group-Shaped' }, [node('parent')])])
	)
	const metadata = await service.communityMetadata(COMMUNITY_JID)
	assert.equal(metadata.id, COMMUNITY_JID)
	assert.equal(metadata.subject, 'Group-Shaped')
})

test('item 372: fetchLinkedGroups accepts the <community> answer shape for the caller node', async () => {
	const { service } = serviceWith((sent) => {
		const child = sent.content[0]
		if (child.tag === 'query') {
			return iqResult([node('community', { id: '120363000000000001', subject: 'Community-Shaped' }, [node('parent')])])
		}

		return iqResult([node('sub_groups', {}, [node('group', { id: '120363000000000009', subject: 'Sub' })])])
	})
	const result = await service.communityFetchLinkedGroups(COMMUNITY_JID)
	assert.equal(result.communityJid, COMMUNITY_JID)
	assert.equal(result.linkedGroups.length, 1)
})

test('item 372 control: communityMetadata still accepts the <community> shape', async () => {
	const { service } = serviceWith(() =>
		iqResult([node('community', { id: '120363000000000001', subject: 'Community-Shaped' }, [node('parent')])])
	)
	const metadata = await service.communityMetadata(COMMUNITY_JID)
	assert.equal(metadata.subject, 'Community-Shaped')
})

test('item 372 control: the identity binding still refuses a foreign answer under either tag', async () => {
	const { service } = serviceWith(() =>
		iqResult([node('group', { id: '120363000000000777', subject: 'Foreign' }, [node('parent')])])
	)
	await assert.rejects(
		() => service.communityMetadata(COMMUNITY_JID),
		(error) => error?.code === 'communities/invalid-response'
	)
})
