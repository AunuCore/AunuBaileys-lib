// fix326-b5-status-identity-hosted-leading-zero.test.mjs — batch 3.0.26 B5
// item 88 (HB-849 addendum 32): the own-status guard and the
// self-picture token guard compared user + server verbatim —
// one's own hosted form and leading-zero spelling passed as a
// stranger. Trials fail without the fix; controls pin the
// same-form refusals and the stranger path.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { ContactsService } from '../dist/esm/services/contacts.js'
import { buildStatusReactionPlan, buildStatusViewReceiptNode } from '../dist/esm/services/status-interactions.js'

const hasCode = (code) => (err) => err && err.code === code

test('item 88: reacting to one own hosted-form status refuses as own-status', () => {
	assert.throws(
		() => buildStatusReactionPlan({ id: 'S1', author: '628111@s.whatsapp.net', own: '628111@hosted', reaction: 'x' }),
		hasCode('status-interactions/own-status')
	)
})

test('item 88: viewing one own hosted-lid status refuses as own-status', () => {
	assert.throws(
		() => buildStatusViewReceiptNode({ id: 'S1', author: '999@lid', own: '999@hosted.lid' }),
		hasCode('status-interactions/own-status')
	)
})

test('item 88: a leading-zero spelling of one own address refuses as own-status', () => {
	assert.throws(
		() => buildStatusReactionPlan({ id: 'S1', author: '628111@s.whatsapp.net', own: '0628111@s.whatsapp.net', reaction: 'x' }),
		hasCode('status-interactions/own-status')
	)
	assert.throws(
		() => buildStatusViewReceiptNode({ id: 'S1', author: '0628111@s.whatsapp.net', own: '628111@s.whatsapp.net' }),
		hasCode('status-interactions/own-status')
	)
})

test('item 88 control: a stranger status still plans and receipts', () => {
	const plan = buildStatusReactionPlan({ id: 'S1', author: '628111@s.whatsapp.net', own: '628222@s.whatsapp.net', reaction: 'x' })
	assert.deepEqual(plan.statusJidList, ['628111@s.whatsapp.net', '628222@s.whatsapp.net'])
	const receipt = buildStatusViewReceiptNode({ id: 'S1', author: '628111@hosted', own: '628222@s.whatsapp.net' })
	assert.equal(receipt.attrs.participant, '628111@hosted')
})

const makeContacts = (meId) => {
	const sent = []
	const port = {
		query: async (stanza) => {
			sent.push(stanza)
			return { tag: 'iq', attrs: { type: 'result' }, content: [{ tag: 'picture', attrs: { url: 'https://mmg.whatsapp.net/y' } }] }
		},
		sendNode: () => {},
		onNode: () => () => {},
		creds: () => ({ me: { id: meId } }),
		buildTcTokenNode: async () => ({ tag: 'tctoken', attrs: { t: String(Math.floor(Date.now() / 1000)) }, content: new Uint8Array([1]) })
	}
	const contacts = new ContactsService(port, new TypedBus())
	const attached = () => {
		const picture = sent[0]?.content?.find((child) => child.tag === 'picture')
		return Array.isArray(picture?.content) && picture.content.some((child) => child.tag === 'tctoken')
	}
	return { contacts, attached }
}

test('item 88: our own hosted picture target carries no token', async () => {
	const { contacts, attached } = makeContacts('628111@hosted')
	await contacts.profilePictureUrl('628111@s.whatsapp.net')
	assert.equal(attached(), false, 'the hosted self form is recognised as self')
	contacts.dispose()
})

test('item 88 control: a stranger picture target still carries the token', async () => {
	const { contacts, attached } = makeContacts('628999@s.whatsapp.net')
	await contacts.profilePictureUrl('628111@s.whatsapp.net')
	assert.equal(attached(), true)
	contacts.dispose()
})
