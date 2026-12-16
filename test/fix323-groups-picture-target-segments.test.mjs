// fix323-groups-picture-target-segments.test.mjs — batch
// 3.0.23 group G1 item 34 (HB-849 addendum 22): a group
// picture target with more than two hyphen segments
// ('1-2-3@g.us') departed as a ghost picture owner, while
// every sibling group-id gate binds a group userpart to one
// or two decimal segments (the legacy creator-timestamp
// form). The picture target now takes the same segment
// bound. Fully offline; fake ports only.

import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { ContactsService } from '../dist/esm/services/contacts.js'

const VALID = 'https://mmg.whatsapp.net/v/t61.24694-24/pic.jpg'

const makeContacts = () => {
	const queries = []
	const port = {
		async query(queried) {
			queries.push(queried)
			return { tag: 'iq', attrs: { type: 'result' }, content: [{ tag: 'picture', attrs: { url: VALID } }] }
		},
		sendNode: () => {},
		onNode: () => () => {},
		state: () => 'open',
		creds: () => undefined,
		signal: undefined,
		identity: undefined
	}
	return { contacts: new ContactsService(port), queries }
}

const hasCode = (code) => (err) => err instanceof KernelError && err.code === code

test('HB-849 add. 22: a group picture target with three segments is refused before any query', async () => {
	const { contacts, queries } = makeContacts()
	await assert.rejects(contacts.profilePictureUrl('1-2-3@g.us'), hasCode('service/invalid-request'))
	await assert.rejects(contacts.profilePictureUrl('1-2-3-4@g.us'), hasCode('service/invalid-request'))
	assert.equal(queries.length, 0, 'no picture query departed for a ghost group')
})

test('HB-849 add. 22 control: one- and two-segment group targets still depart canonically', async () => {
	const { contacts, queries } = makeContacts()
	assert.equal(await contacts.profilePictureUrl('120363001@g.us'), VALID)
	assert.equal(await contacts.profilePictureUrl('123-456@g.us'), VALID)
	assert.equal(await contacts.profilePictureUrl('001-002@g.us'), VALID)
	assert.deepEqual(
		queries.map((queried) => queried.attrs.target),
		['120363001@g.us', '123-456@g.us', '1-2@g.us']
	)
})

test('HB-849 add. 22 control: user and newsletter targets are unchanged', async () => {
	const { contacts, queries } = makeContacts()
	assert.equal(await contacts.profilePictureUrl('628111@s.whatsapp.net'), VALID)
	assert.equal(await contacts.profilePictureUrl('120363001@newsletter'), VALID)
	await assert.rejects(contacts.profilePictureUrl('628-628111@s.whatsapp.net'), hasCode('service/invalid-request'))
	assert.equal(queries.length, 2)
})
