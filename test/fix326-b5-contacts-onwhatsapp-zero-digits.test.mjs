// fix326-b5-contacts-onwhatsapp-zero-digits.test.mjs — batch 3.0.26 B5
// item 78 (HB-591 addendum 12): onWhatsApp entries with raw
// digits only behind the '@'/':' cut ('abc@123', ':19') passed
// the digit gate, departed as contact '+', and vanished with
// no verdict. Trials fail without the fix; controls pin the
// healthy number path.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { ContactsService } from '../dist/esm/services/contacts.js'

const hasCode = (code) => (err) => err && err.code === code

const makeContacts = () => {
	const sent = []
	const port = {
		query: async (stanza) => {
			sent.push(stanza)
			return { tag: 'iq', attrs: { type: 'result' }, content: [{ tag: 'usync', attrs: {}, content: [{ tag: 'list', attrs: {}, content: [] }] }] }
		},
		sendNode: () => {},
		onNode: () => () => {},
		creds: () => undefined
	}
	return { contacts: new ContactsService(port, new TypedBus()), sent }
}

test('item 78: an entry whose digits hide behind the domain cut is refused before any query', async () => {
	const { contacts, sent } = makeContacts()
	await assert.rejects(() => contacts.onWhatsApp(['abc@123']), hasCode('service/invalid-request'))
	assert.equal(sent.length, 0, 'no contact + query departs')
	contacts.dispose()
})

test('item 78: a device-suffix-only entry is refused before any query', async () => {
	const { contacts, sent } = makeContacts()
	await assert.rejects(() => contacts.onWhatsApp([':19']), hasCode('service/invalid-request'))
	assert.equal(sent.length, 0)
	contacts.dispose()
})

test('item 78 control: a healthy number still earns its exactly-once verdict', async () => {
	const { contacts } = makeContacts()
	const results = await contacts.onWhatsApp(['628111'])
	assert.deepEqual(results, [{ jid: '628111@s.whatsapp.net', exists: false, verified: false }])
	contacts.dispose()
})
