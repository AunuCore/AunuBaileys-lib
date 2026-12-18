// fix328-fix1265-linked-groups-zero-parse-refusal.test.mjs
// HB-795 add.73: a sub_groups container whose group
// entries all failed to parse resolved an empty linked
// listing, fabricating a community with no sub-groups.

import assert from 'node:assert/strict'
import test, { after } from 'node:test'

import { CommunitiesService } from '../dist/esm/services/communities.js'

const keepalive = setInterval(() => {}, 1000)
after(() => clearInterval(keepalive))

const PARENT = '120363999999999999@g.us'
const SUB = '120363111111111111@g.us'
const iqResult = (content) => ({ tag: 'iq', attrs: { type: 'result' }, content })

const makeService = () => {
	let subContent = []
	const port = {
		query: async (node) => {
			const child = node.content?.[0]
			if (child?.tag === 'sub_groups') return iqResult(subContent)
			return iqResult([{
				tag: 'group', attrs: { id: SUB, subject: 'Sub Grup', size: '1' },
				content: [
					{ tag: 'participant', attrs: { jid: '628111@s.whatsapp.net' } },
					{ tag: 'linked_parent', attrs: { jid: PARENT } }
				]
			}])
		}
	}
	const bus = { on: () => () => {}, emit: () => {} }
	const svc = new CommunitiesService(port, bus)
	svc.start()
	return { svc, setSub: (content) => { subContent = content } }
}

test('fix1265: an all-malformed sub_groups listing refuses', async () => {
	const { svc, setSub } = makeService()
	setSub([{ tag: 'sub_groups', attrs: {}, content: [
		{ tag: 'group', attrs: { subject: 'Tanpa Id' } },
		{ tag: 'group', attrs: { id: 'abc@g.us', subject: 'Id Hantu' } }
	] }])
	await assert.rejects(svc.communityFetchLinkedGroups(SUB), (err) => err.code === 'communities/invalid-response')
	svc.dispose()
})

test('fix1265 control: an empty sub_groups container stays a genuine empty listing', async () => {
	const { svc, setSub } = makeService()
	setSub([{ tag: 'sub_groups', attrs: {}, content: [] }])
	const result = await svc.communityFetchLinkedGroups(SUB)
	assert.equal(result.linkedGroups.length, 0)
	assert.equal(result.communityJid, PARENT)
	svc.dispose()
})

test('fix1265 control: a valid sub-group still lists', async () => {
	const { svc, setSub } = makeService()
	setSub([{ tag: 'sub_groups', attrs: {}, content: [{ tag: 'group', attrs: { id: SUB, subject: 'Sub Grup' } }] }])
	const result = await svc.communityFetchLinkedGroups(SUB)
	assert.equal(result.linkedGroups.length, 1)
	svc.dispose()
})
