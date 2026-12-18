// fix329-fix1306 — batch 3.0.29 item 39 (HB-795 addendum 74):
// bulk completion filled paired fields independently, so two
// copies of one group fabricated pairings no copy stated: a
// description body from copy 1 paired with copy 2's id, a
// subject with another subject's author, an owner with a
// foreign ownerPn. Completion now fills paired fields only
// as their stated unit (the parser/merge discipline).

import assert from 'node:assert/strict'
import test from 'node:test'

import { GroupsService } from '../dist/esm/services/groups.js'

const enc = new TextEncoder()
const iqResult = (content) => ({ tag: 'iq', attrs: { type: 'result' }, content })
const groupNode = (attrs, content) => ({ tag: 'group', attrs, ...(content ? { content } : {}) })
const descBody = (body, attrs = {}) => ({ tag: 'description', attrs, content: [{ tag: 'body', attrs: {}, content: enc.encode(body) }] })
const descIdOnly = (id) => ({ tag: 'description', attrs: { id }, content: [] })

const bulkService = (groups) => {
	const queries = []
	const port = {
		query: async (node) => {
			queries.push(node)
			if (node.content?.[0]?.tag === 'participating') {
				return iqResult([{ tag: 'groups', attrs: {}, content: groups }])
			}

			return iqResult([])
		}
	}
	const bus = { emit: () => {}, on: () => () => {} }
	return { svc: new GroupsService(port, bus), queries }
}

const fetchMeta = async (groups) => {
	const { svc } = bulkService(groups)
	const data = await svc.fetchAllParticipating()
	return data['111@g.us']
}

test('fix1306: a body from one copy never pairs with an id-only copy', async () => {
	const meta = await fetchMeta([
		groupNode({ id: '111@g.us', subject: 'Grup' }, [descBody('BodyA')]),
		groupNode({ id: '111@g.us', subject: 'Grup' }, [descIdOnly('descB')])
	])
	assert.equal(meta.description, 'BodyA')
	assert.equal(meta.descriptionId, undefined, 'descB named a body this record does not carry')
})

test('fix1306: subject attribution completes only for the same subject', async () => {
	const meta = await fetchMeta([
		groupNode({ id: '111@g.us', subject: 'Satu' }),
		groupNode({ id: '111@g.us', subject: 'Dua', s_o: '628222@s.whatsapp.net', s_t: '1700000000' })
	])
	assert.equal(meta.subject, 'Satu')
	assert.equal(meta.subjectAuthor, undefined, 'the author of "Dua" does not describe "Satu"')
	assert.equal(meta.subjectSetAt, undefined)
})

test('fix1306: a foreign ownerPn never pairs with the winning owner', async () => {
	const meta = await fetchMeta([
		groupNode({ id: '111@g.us', subject: 'Grup', creator: '628111@s.whatsapp.net' }),
		groupNode({ id: '111@g.us', subject: 'Grup', creator: '999888@lid', creator_pn: '628999@s.whatsapp.net' })
	])
	assert.equal(meta.owner, '628111@s.whatsapp.net')
	assert.equal(meta.ownerPn, undefined, '628999 pairs with the LID owner of copy 2, not with 628111')
})

test('fix1306 control: a pair stated by one copy completes whole', async () => {
	const single = await fetchMeta([groupNode({ id: '111@g.us', subject: 'Grup' }, [descBody('BodyA', { id: 'descA' })])])
	assert.equal(single.description, 'BodyA')
	assert.equal(single.descriptionId, 'descA')

	const completed = await fetchMeta([
		groupNode({ id: '111@g.us', subject: 'Grup' }),
		groupNode({ id: '111@g.us', subject: 'Grup' }, [descBody('BodyA', { id: 'descA' })])
	])
	assert.equal(completed.description, 'BodyA')
	assert.equal(completed.descriptionId, 'descA')

	const lid = await fetchMeta([groupNode({ id: '111@g.us', subject: 'Grup', creator: '999888@lid', creator_pn: '628999@s.whatsapp.net' })])
	assert.equal(lid.owner, '999888@lid')
	assert.equal(lid.ownerPn, '628999@s.whatsapp.net')
})
