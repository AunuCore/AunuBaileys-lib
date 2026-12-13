// FIX 3.1.3 batch L — SW CH: first-class channel-status posting.
//
// Covers the two halves of the feature:
//  - parseNewsletterMetadata surfaces viewer_metadata.role as
//    viewerRole (the metadata query already requests viewer
//    metadata; the role used to be dropped on the floor).
//  - ChannelStatusService gates posting on that role (OWNER/ADMIN
//    only, fail closed), derives the stanza type only for text
//    content, stamps a fresh message id, and sends the recorded
//    <status>/<plaintext> publish stanza.

import assert from 'node:assert/strict'
import test from 'node:test'

import { parseNewsletterMetadata } from '../dist/esm/services/newsletter.js'
import { ChannelStatusService } from '../dist/esm/services/newsletter-status.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'

const CHANNEL_JID = '120363000000000001@newsletter'

const makeFakePort = () => {
	const sent = []
	const port = {
		sendNode: (node) => {
			sent.push(node)
		},
		onNode: () => () => {},
		query: async () => {
			throw new Error('query is not used by ChannelStatusService')
		},
		state: () => 'open',
		creds: () => undefined,
		signal: undefined,
		identity: undefined
	}
	return { port, sent }
}

const metadataWithRole = (role) => ({
	id: CHANNEL_JID,
	name: 'Channel',
	...(role !== undefined ? { viewerRole: role } : {})
})

const makeService = (role) => {
	const fake = makeFakePort()
	const service = new ChannelStatusService(fake.port, async () => metadataWithRole(role))
	return { service, sent: fake.sent }
}

const hasCode = (code) => (err) => err?.code === code

// ---- parseNewsletterMetadata: viewerRole ------------------------------------

test('SW CH: viewer_metadata.role surfaces as viewerRole and mute still parses', () => {
	const metadata = parseNewsletterMetadata({
		id: CHANNEL_JID,
		name: 'Channel',
		viewer_metadata: { mute: 'OFF', role: 'ADMIN' }
	})
	assert.equal(metadata.viewerRole, 'ADMIN')
	assert.equal(metadata.muteState, 'OFF')
})

test('SW CH: without viewer_metadata the viewerRole stays undefined', () => {
	const metadata = parseNewsletterMetadata({ id: CHANNEL_JID, name: 'Channel' })
	assert.equal(metadata.viewerRole, undefined)
	assert.equal(metadata.muteState, undefined)
})

// ---- postTextStatus happy path ------------------------------------------------

test('SW CH: OWNER posts a text status as a recorded <status> stanza', async () => {
	const { service, sent } = makeService('OWNER')
	const result = await service.postTextStatus(CHANNEL_JID, 'hello channel')
	assert.equal(sent.length, 1)
	const node = sent[0]
	assert.equal(node.tag, 'status')
	assert.equal(node.attrs.to, CHANNEL_JID)
	assert.equal(node.attrs.type, 'text')
	assert.equal(typeof node.attrs.id, 'string')
	assert.ok(node.attrs.id.length > 0)
	assert.equal(node.content.length, 1)
	assert.equal(node.content[0].tag, 'plaintext')
	assert.deepEqual(node.content[0].content, buildMessageProto({ text: 'hello channel' }))
	assert.deepEqual(result, { id: node.attrs.id, jid: CHANNEL_JID, type: 'text' })
})

// ---- postStatus happy path, non-text with explicit type -----------------------

test('SW CH: ADMIN posts a non-text status with an explicit type', async () => {
	const { service, sent } = makeService('ADMIN')
	const content = {
		image: {
			url: 'https://mmg.whatsapp.net/status.jpg',
			mimetype: 'image/jpeg',
			fileSha256: new Uint8Array(32),
			mediaKey: new Uint8Array(32).fill(9)
		}
	}
	const result = await service.postStatus({ jid: CHANNEL_JID, content, type: 'image' })
	assert.equal(sent.length, 1)
	const node = sent[0]
	assert.equal(node.tag, 'status')
	assert.equal(node.attrs.to, CHANNEL_JID)
	assert.equal(node.attrs.type, 'image')
	assert.deepEqual(node.content[0].content, buildMessageProto(content))
	assert.deepEqual(result, { id: node.attrs.id, jid: CHANNEL_JID, type: 'image' })
})

// ---- refusals -------------------------------------------------------------------

test('SW CH: SUBSCRIBER is refused as not-admin and nothing is sent', async () => {
	const { service, sent } = makeService('SUBSCRIBER')
	await assert.rejects(service.postTextStatus(CHANNEL_JID, 'hi'), hasCode('newsletter-status/not-admin'))
	assert.equal(sent.length, 0)
})

test('SW CH: GUEST is refused as not-admin', async () => {
	const { service } = makeService('GUEST')
	await assert.rejects(service.postTextStatus(CHANNEL_JID, 'hi'), hasCode('newsletter-status/not-admin'))
})

test('SW CH: a missing viewerRole fails closed as not-admin', async () => {
	const { service, sent } = makeService(undefined)
	await assert.rejects(service.postTextStatus(CHANNEL_JID, 'hi'), hasCode('newsletter-status/not-admin'))
	assert.equal(sent.length, 0)
})

test('SW CH: a non-newsletter jid is refused as invalid-jid', async () => {
	const { service } = makeService('OWNER')
	await assert.rejects(service.postTextStatus('6281234567@s.whatsapp.net', 'hi'), hasCode('newsletter-status/invalid-jid'))
})

test('SW CH: non-text content without a type is refused as type-required', async () => {
	const { service, sent } = makeService('OWNER')
	const content = {
		image: {
			url: 'https://mmg.whatsapp.net/status.jpg',
			mimetype: 'image/jpeg',
			fileSha256: new Uint8Array(32),
			mediaKey: new Uint8Array(32).fill(9)
		}
	}
	await assert.rejects(service.postStatus({ jid: CHANNEL_JID, content }), hasCode('newsletter-status/type-required'))
	assert.equal(sent.length, 0)
})

test('SW CH: an empty text status is refused structurally', async () => {
	const { service, sent } = makeService('OWNER')
	await assert.rejects(service.postTextStatus(CHANNEL_JID, ''), hasCode('newsletter-status/invalid-input'))
	assert.equal(sent.length, 0)
})

// ---- constructor guards -----------------------------------------------------------

test('SW CH: the constructor refuses an unusable port and a missing fetchMetadata', () => {
	assert.throws(() => new ChannelStatusService(undefined, async () => metadataWithRole('OWNER')), hasCode('newsletter-status/invalid-port'))
	assert.throws(() => new ChannelStatusService({}, async () => metadataWithRole('OWNER')), hasCode('newsletter-status/invalid-port'))
	const fake = makeFakePort()
	assert.throws(() => new ChannelStatusService(fake.port, undefined), hasCode('newsletter-status/invalid-input'))
})
