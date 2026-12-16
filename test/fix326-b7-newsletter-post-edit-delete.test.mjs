// fix326-b7-newsletter-post-edit-delete — batch 3.0.26
// item 48 (HB-1083): channel post edit/revoke
// allocated — edit="3" with the edited-message
// protocol payload, edit="8" with the plaintext
// emptied, both addressed under the original post id
// and ack-tracked. Trials fail without the allocation
// (the builders do not exist); controls pin the
// healthy stanzas and refusals.

import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { NewsletterService, buildNewsletterPostEditNode, buildNewsletterPostRevokeNode } from '../dist/esm/services/newsletter.js'
import { parseMessageProto } from '../dist/esm/services/message-proto.js'

const hasCode = (code) => (err) => err instanceof KernelError && err.code === code
const CHANNEL = '120363999999999999@newsletter'
const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })

class FakePort {
	constructor() {
		this.queries = []
	}

	sendNode() {}

	onNode() {
		return () => {}
	}

	async query(queried) {
		this.queries.push(queried)
		return node('iq', { type: 'result' }, [])
	}

	creds() {
		return { me: { id: '628111@s.whatsapp.net' } }
	}
}

test('item 48: the edit stanza carries edit="3" under the original id with the edited payload', () => {
	const built = buildNewsletterPostEditNode(CHANNEL, 'POST1', { text: 'edited body' })
	assert.equal(built.tag, 'message')
	assert.deepEqual(built.attrs, { to: CHANNEL, id: 'POST1', type: 'text', edit: '3' })
	assert.equal(built.content[0].tag, 'plaintext')
	assert.ok(built.content[0].content.length > 0)
})

test('item 48: the edit payload decodes as a protocol edit of the original post', async () => {
	const built = buildNewsletterPostEditNode(CHANNEL, 'POST1', { text: 'edited body' })
	const bytes = built.content[0].content
	// The payload is a protocol message (field 12, type 14) whose edited
	// message (field 14) is the replacement text message.
	const { readProtoFields } = await import('../dist/esm/kernel/session/proto.js')
	const protocol = readProtoFields(readProtoFields(bytes).find((f) => f.field === 12).bytes)
	assert.equal(protocol.find((f) => f.field === 2).varint, 14n)
	const edited = parseMessageProto(protocol.find((f) => f.field === 14).bytes)
	assert.equal(edited.content.text, 'edited body')
})

test('item 48: the revoke stanza carries edit="8" with an emptied plaintext', () => {
	const built = buildNewsletterPostRevokeNode(CHANNEL, 'POST1')
	assert.deepEqual(built.attrs, { to: CHANNEL, id: 'POST1', edit: '8' })
	assert.equal(built.content[0].tag, 'plaintext')
	assert.equal(built.content[0].content.length, 0)
})

test('item 48: service sends are ack-tracked through the port', async () => {
	const port = new FakePort()
	const newsletter = new NewsletterService(port)
	await newsletter.editNewsletterPost(CHANNEL, 'POST1', { text: 'v2' })
	await newsletter.deleteNewsletterPost(CHANNEL, 'POST1')
	assert.equal(port.queries.length, 2)
	assert.equal(port.queries[0].attrs.edit, '3')
	assert.equal(port.queries[1].attrs.edit, '8')
	newsletter.dispose()
})

test('item 48: controls — non-text edits need an explicit type, ghost ids refuse', () => {
	assert.throws(() => buildNewsletterPostEditNode(CHANNEL, 'POST1', { location: { latitude: 1, longitude: 2 } }), hasCode('service/invalid-request'))
	const typed = buildNewsletterPostEditNode(CHANNEL, 'POST1', { location: { latitude: 1, longitude: 2 } }, 'media')
	assert.equal(typed.attrs.type, 'media')
	assert.throws(() => buildNewsletterPostRevokeNode('628222@s.whatsapp.net', 'POST1'), hasCode('service/invalid-request'))
	assert.throws(() => buildNewsletterPostRevokeNode(CHANNEL, ' '), hasCode('service/invalid-request'))
})
