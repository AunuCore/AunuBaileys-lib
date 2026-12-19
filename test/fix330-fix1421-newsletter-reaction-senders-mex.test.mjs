// fix1421 (HB-795 addendum 88): the reaction-senders Mex
// surface was missing entirely — a channel post's reactors
// could not be listed. The recorded query (id
// 29575462448733991, path
// xwa2_newsletters_reaction_sender_list, input
// {id, server_id}) now backs
// NewsletterService.newsletterReactionSenders with a
// fail-closed sender-list parse. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { NewsletterService, parseNewsletterReactionSenders } from '../dist/esm/services/newsletter.js'

const hasCode = (code) => (err) => err instanceof KernelError && err.code === code
const CHANNEL = '120363999999999999@newsletter'
const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })

class FakePort {
	constructor() {
		this.queries = []
		this.responder = null
	}

	sendNode() {}

	onNode() {
		return () => {}
	}

	async query(queried) {
		this.queries.push(queried)
		return this.responder(queried)
	}

	creds() {
		return { me: { id: '628111@s.whatsapp.net' } }
	}
}

const mexReply = (payload) =>
	node('iq', { type: 'result' }, [node('result', {}, JSON.stringify({ data: { xwa2_newsletters_reaction_sender_list: payload } }))])

test('fix1421: the recorded Mex query lists a post\'s reaction senders', async () => {
	const port = new FakePort()
	port.responder = () => mexReply(['628222@s.whatsapp.net', '628333@s.whatsapp.net'])
	const newsletter = new NewsletterService(port)
	const senders = await newsletter.newsletterReactionSenders(CHANNEL, '987654321')
	assert.deepEqual(senders, ['628222@s.whatsapp.net', '628333@s.whatsapp.net'])

	const queried = port.queries[0]
	const queryNode = queried.content.find((child) => child.tag === 'query')
	assert.equal(queryNode.attrs.query_id, '29575462448733991', 'the recorded query id rides the stanza')
	assert.deepEqual(JSON.parse(new TextDecoder().decode(queryNode.content)), {
		variables: { input: { id: CHANNEL, server_id: '987654321' } }
	})
	newsletter.dispose()
})

test('fix1421: record-shaped entries parse, duplicates keep first occurrence', () => {
	assert.deepEqual(
		parseNewsletterReactionSenders([
			{ jid: '628222@s.whatsapp.net' },
			{ id: '628333@s.whatsapp.net' },
			'628222@s.whatsapp.net'
		]),
		['628222@s.whatsapp.net', '628333@s.whatsapp.net']
	)
	assert.deepEqual(parseNewsletterReactionSenders({ senders: ['628222@s.whatsapp.net'] }), ['628222@s.whatsapp.net'])
	assert.deepEqual(parseNewsletterReactionSenders([]), [])
})

test('fix1421: malformed payloads and inputs refuse structurally', async () => {
	assert.throws(() => parseNewsletterReactionSenders({ nope: [] }), hasCode('service/invalid-response'))
	assert.throws(() => parseNewsletterReactionSenders([42]), hasCode('service/invalid-response'))
	assert.throws(() => parseNewsletterReactionSenders([{ name: 'x' }]), hasCode('service/invalid-response'))
	assert.throws(() => parseNewsletterReactionSenders('628222@s.whatsapp.net'), hasCode('service/invalid-response'))

	const port = new FakePort()
	port.responder = () => mexReply([])
	const newsletter = new NewsletterService(port)
	await assert.rejects(() => newsletter.newsletterReactionSenders('628222@s.whatsapp.net', '1'), hasCode('service/invalid-request'))
	await assert.rejects(() => newsletter.newsletterReactionSenders(CHANNEL, ''), hasCode('service/invalid-request'))
	assert.equal(port.queries.length, 0, 'refused inputs never reach the wire')
	newsletter.dispose()
})
