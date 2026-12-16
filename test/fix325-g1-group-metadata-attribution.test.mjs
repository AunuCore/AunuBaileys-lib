// fix325-g1-group-metadata-attribution.test.mjs — batch 3.0.25 G1
// item 206 (HB-1078): group/community metadata attribution was dropped by the parsers — s_o/s_t, description participant/t and creator_pn never reached the host
// Trials fail without the fix; controls pin healthy input.


import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'

import { CommunitiesService, parseCommunityNode } from '../dist/esm/services/communities.js'
import { GroupsService, parseGroupNode } from '../dist/esm/services/groups.js'

const GROUP = '120363000000000111@g.us'
const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })

const attributedGroup = () =>
	node(
		'group',
		{
			id: '120363000000000111',
			subject: 'Grup Atribusi',
			creator: '628999@lid',
			creator_pn: '628999@s.whatsapp.net',
			creator_username: 'ownername',
			s_o: '628111@lid',
			s_o_pn: '628111@s.whatsapp.net',
			s_o_username: 'subjectsetter',
			s_t: '1700000100',
			size: '1'
		},
		[
			node('description', { id: 'd1', participant: '628222@s.whatsapp.net', participant_pn: '628222@s.whatsapp.net', participant_username: 'descsetter', t: '1700000200' }, [
				node('body', {}, 'Deskripsi grup')
			]),
			node('participant', { jid: '628111@s.whatsapp.net' })
		]
	)

test('item 206: group metadata carries subject, description and owner attribution', () => {
	const metadata = parseGroupNode(attributedGroup())
	assert.equal(metadata.subject, 'Grup Atribusi')
	assert.equal(metadata.subjectAuthor, '628111@lid')
	assert.equal(metadata.subjectAuthorPn, '628111@s.whatsapp.net')
	assert.equal(metadata.subjectAuthorUsername, 'subjectsetter')
	assert.equal(metadata.subjectSetAt, 1_700_000_100)
	assert.equal(metadata.description, 'Deskripsi grup')
	assert.equal(metadata.descriptionAuthor, '628222@s.whatsapp.net')
	assert.equal(metadata.descriptionAuthorPn, '628222@s.whatsapp.net')
	assert.equal(metadata.descriptionAuthorUsername, 'descsetter')
	assert.equal(metadata.descriptionSetAt, 1_700_000_200)
	assert.equal(metadata.owner, '628999@lid')
	assert.equal(metadata.ownerPn, '628999@s.whatsapp.net')
	assert.equal(metadata.ownerUsername, 'ownername')
})

test('item 206: ghost attribution forms are omitted, never fabricated', () => {
	const metadata = parseGroupNode(
		node('group', { id: '120363000000000111', subject: 'Grup', s_o: 'abc@g.us', s_o_pn: '120363000000000111@newsletter', s_t: 'bukan-angka', creator_pn: 'xyz' }, [])
	)
	assert.equal(metadata.subjectAuthor, undefined)
	assert.equal(metadata.subjectAuthorPn, undefined)
	assert.equal(metadata.subjectSetAt, undefined)
	assert.equal(metadata.ownerPn, undefined)
})

test('item 206: community metadata carries the same attribution', () => {
	const metadata = parseCommunityNode(
		node(
			'community',
			{ id: '120363000000000111', subject: 'Komunitas', creator: '628999@s.whatsapp.net', creator_pn: '+62 8999', s_o: '628111@s.whatsapp.net', s_t: '1700000100' },
			[
				node('parent', {}),
				node('description', { id: 'd1', participant: '628111@lid', participant_pn: '628111@s.whatsapp.net', t: '1700000200' }, [node('body', {}, 'Deskripsi komunitas')])
			]
		)
	)
	assert.equal(metadata.subjectAuthor, '628111@s.whatsapp.net')
	assert.equal(metadata.subjectSetAt, 1_700_000_100)
	assert.equal(metadata.descriptionAuthor, '628111@lid')
	assert.equal(metadata.descriptionAuthorPn, '628111@s.whatsapp.net')
	assert.equal(metadata.descriptionSetAt, 1_700_000_200)
	assert.equal(metadata.ownerPn, '628999@s.whatsapp.net')
})

test('item 206: attribution survives the service fetch and the cache merge', async () => {
	const port = {
		onNode: () => () => {},
		sendNode: () => {},
		query: async () => node('iq', { type: 'result' }, [attributedGroup()])
	}
	const bus = new TypedBus()
	const groups = new GroupsService(port, bus)
	const fetched = await groups.getGroupMetadata(GROUP)
	assert.equal(fetched.subjectAuthor, '628111@lid')
	bus.emit('groups.update', { groups: [{ id: GROUP, subject: 'Subjek Baru', author: '628333@s.whatsapp.net' }] })
	const merged = await groups.getGroupMetadata(GROUP)
	assert.equal(merged.subject, 'Subjek Baru')
	assert.equal(merged.subjectAuthor, '628333@s.whatsapp.net', 'the notification actor pairs with the subject it set')
	assert.equal(merged.subjectSetAt, undefined, 'the superseded subject stamp does not pair with the new subject')
	groups.dispose()
})

test('item 206 control: metadata without attribution attrs parses as before', () => {
	const metadata = parseGroupNode(node('group', { id: '120363000000000111', subject: 'Polos' }, []))
	assert.equal(metadata.subject, 'Polos')
	assert.equal(metadata.subjectAuthor, undefined)
	assert.equal(metadata.descriptionAuthor, undefined)
})
