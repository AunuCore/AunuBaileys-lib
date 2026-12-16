// fix323-groups-community-bot-product.test.mjs — batch 3.0.23
// group G1 item 30 (HB-914 addendum 10): the community roster
// parser never read the participant `bot_product` attribute,
// so a bot participant's recorded product surfaced in group
// metadata but was dropped in community metadata. The
// closed-set read and the cross-form merge now mirror the
// group roster. Fully offline; parser paths only.

import assert from 'node:assert/strict'
import test from 'node:test'

import { parseCommunityNode } from '../dist/esm/services/communities.js'
import { parseGroupNode } from '../dist/esm/services/groups.js'

const node = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) {
		built.content = content
	}

	return built
}

const communityWith = (children) => node('community', { id: '120363000000000002@g.us', subject: 'Komunitas' }, children)
const groupWith = (children) => node('group', { id: '120363000000000002@g.us', subject: 'Grup' }, children)

test('HB-914 add. 10: the community roster surfaces recorded bot_product values only', () => {
	const metadata = parseCommunityNode(
		communityWith([
			node('participant', { jid: '628111@s.whatsapp.net', bot_product: '1p_MetaAI' }),
			node('participant', { jid: '628222@s.whatsapp.net', bot_product: '3p_Agent' }),
			node('participant', { jid: '628333@s.whatsapp.net', bot_product: '9p_Unrecorded' }),
			node('participant', { jid: '628444@s.whatsapp.net' })
		])
	)
	assert.equal(metadata.participants[0].botProduct, '1p_MetaAI')
	assert.equal(metadata.participants[1].botProduct, '3p_Agent')
	assert.equal(metadata.participants[2].botProduct, undefined, 'an unrecorded product value is not surfaced')
	assert.equal(metadata.participants[3].botProduct, undefined)
})

test('HB-914 add. 10 control: the group roster surfaces the same values', () => {
	const metadata = parseGroupNode(
		groupWith([node('participant', { jid: '628111@s.whatsapp.net', bot_product: '1p_MetaAI' })])
	)
	assert.equal(metadata.participants[0].botProduct, '1p_MetaAI')
})

test('HB-914 add. 10: a cross-form community entry completes the bot verdict', () => {
	const metadata = parseCommunityNode(
		communityWith([
			node('participant', { jid: '628111@s.whatsapp.net' }),
			node('participant', { jid: '628555@lid', phone_number: '628111', bot_product: '1p_MetaAI' })
		])
	)
	assert.equal(metadata.participants.length, 1, 'the two forms are one participant')
	assert.equal(metadata.participants[0].id, '628111@s.whatsapp.net')
	assert.equal(metadata.participants[0].botProduct, '1p_MetaAI')
})

test('HB-914 add. 10: an exact same-id duplicate keeps the first bot verdict whole', () => {
	const metadata = parseCommunityNode(
		communityWith([
			node('participant', { jid: '628111@s.whatsapp.net' }),
			node('participant', { jid: '628111@s.whatsapp.net', bot_product: '1p_MetaAI' })
		])
	)
	assert.equal(metadata.participants.length, 1)
	assert.equal(metadata.participants[0].botProduct, undefined, 'a same-id duplicate does not complete the verdict')
})
