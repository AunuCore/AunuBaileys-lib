// fix328-fix1172 — batch 3.0.28 item 6 (HB-865 addendum 9):
// the group/community parsers accepted a linked_parent
// naming the node itself — a group named itself its own
// parent community, the self candidate settled the field
// and hid the real parent behind it — and the sub_groups
// listing returned the community as its own sub-group.
// A self candidate now states nothing, and the listing
// skips the community's own id. Trials fail without the
// fix; controls pin the real parent and the domain guard.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { CommunitiesService, parseCommunityNode } from '../dist/esm/services/communities.js'
import { parseGroupNode } from '../dist/esm/services/groups.js'

const groupNode = (id, extra = []) => ({
	tag: 'group',
	attrs: { id, subject: 'S', creator: '628111@s.whatsapp.net', creation: '1700000000' },
	content: [{ tag: 'participant', attrs: { jid: '628111@s.whatsapp.net', type: 'superadmin' } }, ...extra]
})

test('fix1172: a self linked_parent does not settle the field', () => {
	const metadata = parseGroupNode(
		groupNode('123@g.us', [
			{ tag: 'linked_parent', attrs: { jid: '123@g.us' } },
			{ tag: 'linked_parent', attrs: { jid: '999@g.us' } }
		])
	)
	assert.equal(metadata.linkedParent, '999@g.us')
	const selfOnly = parseGroupNode(groupNode('123@g.us', [{ tag: 'linked_parent', attrs: { jid: '123@g.us' } }]))
	assert.equal(selfOnly.linkedParent, undefined)
	const communitySelf = parseCommunityNode({
		tag: 'community',
		attrs: { id: '123@g.us', subject: 'C' },
		content: [
			{ tag: 'linked_parent', attrs: { jid: '123@g.us' } },
			{ tag: 'linked_parent', attrs: { jid: '999@g.us' } }
		]
	})
	assert.equal(communitySelf.linkedParent, '999@g.us')
})

test('fix1172: the sub_groups listing skips the community itself', async () => {
	let call = 0
	const port = {
		async query() {
			call += 1
			if (call === 1) {
				return {
					tag: 'iq',
					attrs: { type: 'result' },
					content: [
						{
							tag: 'group',
							attrs: { id: '999@g.us', subject: 'Comm', creator: '628111@s.whatsapp.net', creation: '1700000000' },
							content: [
								{ tag: 'parent', attrs: {} },
								{ tag: 'participant', attrs: { jid: '628111@s.whatsapp.net', type: 'superadmin' } }
							]
						}
					]
				}
			}

			return {
				tag: 'iq',
				attrs: { type: 'result' },
				content: [
					{
						tag: 'sub_groups',
						attrs: {},
						content: [
							{ tag: 'group', attrs: { id: '999@g.us', subject: 'SelfSub' } },
							{ tag: 'group', attrs: { id: '555@g.us', subject: 'RealSub' } }
						]
					}
				]
			}
		}
	}
	const service = new CommunitiesService(port, new TypedBus())
	const linked = await service.communityFetchLinkedGroups('999@g.us')
	assert.deepEqual(
		linked.linkedGroups.map((group) => group.id),
		['555@g.us']
	)
	service.dispose()
})

test('fix1172 controls: a real parent binds and a user jid still refuses', () => {
	assert.equal(parseGroupNode(groupNode('123@g.us', [{ tag: 'linked_parent', attrs: { jid: '999@g.us' } }])).linkedParent, '999@g.us')
	assert.equal(parseGroupNode(groupNode('123@g.us', [{ tag: 'linked_parent', attrs: { jid: '628111@s.whatsapp.net' } }])).linkedParent, undefined)
})
