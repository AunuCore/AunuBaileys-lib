// fix323-misc-onwhatsapp-credit.test.mjs — batch 3.0.23 G2b item 37:
// HB-591 addendum 11 (an onWhatsApp answer credits only its own number).
// Fully offline against fake ports and in-memory buses.

import assert from 'node:assert/strict'
import test from 'node:test'

import { ContactsService } from '../dist/esm/services/contacts.js'

function makePort(handler) {
	const queries = []
	return {
		queries,
		async query(node) {
			queries.push(node)
			return handler(node, queries)
		},
		onNode() {
			return () => {}
		},
		sendNode() {},
		state() {
			return 'open'
		},
		creds() {
			return { me: { id: '628999@s.whatsapp.net', name: 'Me' } }
		},
		signal: {},
		identity: {}
	}
}

function makeBus() {
	const events = []
	return {
		events,
		emit(event, payload) {
			events.push([event, payload])
		},
		on() {
			return () => {}
		}
	}
}

const usyncResult = (users) => ({
	tag: 'iq',
	attrs: { type: 'result' },
	content: [{ tag: 'usync', attrs: {}, content: [{ tag: 'list', attrs: {}, content: users }] }]
})

const userEntry = (jid, contactText, exists = true) => ({
	tag: 'user',
	attrs: { jid },
	content: [{ tag: 'contact', attrs: exists ? { type: 'in' } : {}, content: contactText }]
})

test('HB-591 addendum 11: an answer for A carrying B digits does not swallow B verdict', async () => {
	// The server answers A with contact text naming B's digits and
	// never answers B at all. B must fall back unverified, not
	// inherit A's exists verdict.
	const port = makePort(() => usyncResult([userEntry('628111@s.whatsapp.net', '628222')]))
	const svc = new ContactsService(port, makeBus())
	const results = await svc.onWhatsApp(['628111', '628222'])
	const byJid = new Map(results.map((entry) => [entry.jid, entry]))
	assert.equal(byJid.get('628111@s.whatsapp.net')?.exists, true)
	const b = byJid.get('628222@s.whatsapp.net')
	assert.ok(b, 'B still earns a result row')
	assert.notEqual(b.exists, true, 'B verdict is not credited from A answer')
})

test('HB-591 addendum 11: a LID answer still credits its PN pair digits', async () => {
	const port = makePort(() => usyncResult([userEntry('123456789@lid', '628333')]))
	const svc = new ContactsService(port, makeBus())
	const results = await svc.onWhatsApp(['628333'])
	assert.equal(results.length, 1)
	assert.equal(results[0].exists, true)
	assert.equal(results[0].jid, '123456789@lid')
})
