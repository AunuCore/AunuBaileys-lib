// fix323-misc-usync-binding.test.mjs — batch 3.0.23 G2b item 33:
// HB-849 addendum 21 (usync targets bound to canonical user jids).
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

const codeOf = (error) => (error && typeof error === 'object' && typeof error.code === 'string' ? error.code : 'NONE')

async function expectCode(fn, code) {
	try {
		await fn()
	} catch (error) {
		assert.equal(codeOf(error), code)
		return error
	}

	assert.fail(`expected throw with code ${code}`)
}

const statusResult = (jid) => ({
	tag: 'iq',
	attrs: { type: 'result' },
	content: [
		{
			tag: 'usync',
			attrs: {},
			content: [
				{
					tag: 'list',
					attrs: {},
					content: [{ tag: 'user', attrs: { jid }, content: [{ tag: 'status', attrs: { t: '1700000000' }, content: 'hello' }] }]
				}
			]
		}
	]
})

test('HB-849 addendum 21: a group address is refused as a usync target before any query departs', async () => {
	const port = makePort(() => statusResult('628111@s.whatsapp.net'))
	const svc = new ContactsService(port, makeBus())
	const error = await expectCode(() => svc.fetchStatus('120363000@g.us'), 'service/invalid-request')
	assert.match(error.message, /requires a user jid/)
	assert.equal(port.queries.length, 0)
})

test('HB-849 addendum 21: a newsletter address and a non-decimal userpart are refused the same way', async () => {
	const port = makePort(() => statusResult('628111@s.whatsapp.net'))
	const svc = new ContactsService(port, makeBus())
	await expectCode(() => svc.fetchStatus('120363000@newsletter'), 'service/invalid-request')
	await expectCode(() => svc.fetchStatus('abc@s.whatsapp.net'), 'service/invalid-request')
	await expectCode(() => svc.fetchBusinessInfo('120363000@g.us'), 'service/invalid-request')
	assert.equal(port.queries.length, 0)
})

test('HB-849 addendum 21: a canonical user target still queries and answers', async () => {
	const port = makePort(() => statusResult('628111@s.whatsapp.net'))
	const svc = new ContactsService(port, makeBus())
	const status = await svc.fetchStatus('628111@s.whatsapp.net')
	assert.equal(status.status, 'hello')
	assert.equal(port.queries.length, 1)
})
