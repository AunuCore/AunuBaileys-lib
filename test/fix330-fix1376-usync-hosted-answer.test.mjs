// fix330-fix1376 — HB-1007 addendum 12 (batch 3.0.30 item 9):
// USync answer selection compared the verbatim server, so a
// query for the plain form answered with the hosted spelling
// of the same peer was refused as a stranger
// (service/invalid-response) — permanently, in both
// directions. The canonical spelling the binding compares
// in now folds the hosted class.

import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { ContactsService } from '../dist/esm/services/contacts.js'

const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })
const iq = (content) => node('iq', { type: 'result' }, content)
const usyncList = (users) => iq([node('usync', {}, [node('list', {}, users)])])
const statusUser = (jid) => node('user', { jid }, [node('status', { t: '1700000000' }, 'hi')])

const makeContacts = (responder) => {
	const port = {
		sent: [],
		queries: [],
		sendNode(sent) {
			port.sent.push(sent)
		},
		async query(queried) {
			port.queries.push(queried)
			return responder(queried)
		},
		onNode: () => () => {},
		state: () => 'open',
		creds: () => ({ me: { id: '628000@s.whatsapp.net' } })
	}
	const bus = { emit: () => {}, on: () => () => {} }
	return { svc: new ContactsService(port, bus, { applyPatch: async () => {} }), port }
}

test('fix1376: a hosted answer earns the plain request its status', async () => {
	const { svc } = makeContacts(() => usyncList([statusUser('628111@hosted')]))
	const status = await svc.fetchStatus('628111@s.whatsapp.net')
	assert.equal(status.jid, '628111@s.whatsapp.net', 'the answer is the requested peer, canonical class spelling')
	assert.equal(status.status, 'hi')
	svc.dispose()
})

test('fix1376: a plain answer earns the hosted request its status', async () => {
	const { svc } = makeContacts(() => usyncList([statusUser('628111@s.whatsapp.net')]))
	const status = await svc.fetchStatus('628111@hosted')
	assert.equal(status.jid, '628111@s.whatsapp.net')
	assert.equal(status.status, 'hi')
	svc.dispose()
})

test('fix1376: the LID spellings answer each other the same way', async () => {
	const { svc } = makeContacts(() => usyncList([statusUser('628999@hosted.lid')]))
	const status = await svc.fetchStatus('628999@lid')
	assert.equal(status.jid, '628999@lid')
	svc.dispose()
})

test('fix1376: a hosted answer behind a stranger is still selected', async () => {
	const { svc } = makeContacts(() => usyncList([statusUser('628222@s.whatsapp.net'), statusUser('628111@hosted')]))
	const status = await svc.fetchStatus('628111@s.whatsapp.net')
	assert.equal(status.jid, '628111@s.whatsapp.net')
	svc.dispose()
})

test('fix1376 control: a true stranger answer still refuses', async () => {
	const { svc } = makeContacts(() => usyncList([statusUser('628222@hosted')]))
	await assert.rejects(
		() => svc.fetchStatus('628111@s.whatsapp.net'),
		(err) => err instanceof KernelError && err.code === 'service/invalid-response',
		'a different userpart is still a different user'
	)
	svc.dispose()
})

test('fix1376 control: the other class with the same userpart still refuses', async () => {
	const { svc } = makeContacts(() => usyncList([statusUser('628111@lid')]))
	await assert.rejects(
		() => svc.fetchStatus('628111@s.whatsapp.net'),
		(err) => err instanceof KernelError && err.code === 'service/invalid-response',
		'class differs and no pairing was stated'
	)
	svc.dispose()
})
