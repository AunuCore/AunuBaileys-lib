// fix325-g1-contact-unknown-key.test.mjs — batch 3.0.25 G1
// item 37 (HB-729 addendum 17): a typo key on the addOrEditContact object was dropped silently — fristName resolved as success without a firstName
// Trials fail without the fix; controls pin healthy input.


import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'

import { ContactsService } from '../dist/esm/services/contacts.js'

const USER = '628111@s.whatsapp.net'
const hasCode = (code) => (err) => err && err.code === code
const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })

test('item 37: a typo contact key refuses before any patch', async () => {
	let patches = 0
	const port = { onNode: () => () => {}, sendNode: () => {}, query: async () => node('iq', { type: 'result' }, []) }
	const contacts = new ContactsService(port, new TypedBus(), {
		applyPatch: async () => {
			patches += 1
		}
	})
	await assert.rejects(() => contacts.addOrEditContact(USER, { fullName: 'Full Name', fristName: 'Typo' }), hasCode('service/invalid-request'))
	assert.equal(patches, 0, 'no patch departs')
	await contacts.addOrEditContact(USER, { fullName: 'Full Name', firstName: 'Full' })
	assert.equal(patches, 1, 'control: the recorded keys patch')
	contacts.dispose()
})
