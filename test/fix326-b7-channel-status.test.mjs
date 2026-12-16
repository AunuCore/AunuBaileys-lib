// fix326-b7-channel-status — batch 3.0.26 items
// 109/110/111 (HB-974 add. 62, HB-982 add. 150, HB-795
// add. 63): the publish builder stamped type text on
// non-text content, the receive parser surfaced an
// unbound stanza type, and the list parser fabricated
// duplicate statuses for one id. Trials fail without
// the fixes; controls pin healthy shapes.

import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { buildChannelStatusPublishNode, parseChannelStatusList, parseChannelStatusNode } from '../dist/esm/services/newsletter-status.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'

const hasCode = (code) => (err) => err instanceof KernelError && err.code === code
const CHANNEL = '120363000000000111@newsletter'
const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })

test('item 109: non-text content without type/media refuses in the builder', () => {
	assert.throws(
		() => buildChannelStatusPublishNode({ jid: CHANNEL, id: 's1', content: { location: { latitude: 1, longitude: 2 } } }),
		hasCode('newsletter-status/type-required')
	)
})

test('item 109: controls — text defaults, media derives, explicit type passes', () => {
	assert.equal(buildChannelStatusPublishNode({ jid: CHANNEL, id: 's1', content: { text: 'hi' } }).attrs.type, 'text')
	assert.equal(buildChannelStatusPublishNode({ jid: CHANNEL, id: 's1', content: { text: 'hi' }, mediaId: 'm1' }).attrs.type, 'media')
	assert.equal(
		buildChannelStatusPublishNode({ jid: CHANNEL, id: 's1', content: { location: { latitude: 1, longitude: 2 } }, type: 'media' }).attrs.type,
		'media'
	)
})

const statusStanza = (type) =>
	node('status', { from: CHANNEL, id: 's1', ...(type !== undefined ? { type } : {}) }, [
		node('plaintext', {}, buildMessageProto({ text: 'hi' }))
	])

test('item 110: an overlong or C1 stanza type is omitted like the list parser omits it', () => {
	assert.equal('type' in parseChannelStatusNode(statusStanza('x'.repeat(5000))), false)
	assert.equal('type' in parseChannelStatusNode(statusStanza('ab')), false)
})

test('item 110: control — a clean stanza type surfaces', () => {
	assert.equal(parseChannelStatusNode(statusStanza('text')).type, 'text')
})

test('item 111: duplicate status ids list once, first copy wins', () => {
	const reply = node('iq', { type: 'result' }, [
		node('statuses', {}, [
			node('status', { id: 'm1', server_id: 's1', type: 'text' }),
			node('status', { id: 'm1', server_id: 's2', type: 'media' }),
			node('status', { id: 'm2', server_id: 's3', type: 'text' })
		])
	])
	const entries = parseChannelStatusList(reply)
	assert.deepEqual(
		entries.map((entry) => [entry.id, entry.serverId]),
		[
			['m1', 's1'],
			['m2', 's3']
		]
	)
})

test('item 111: control — unique ids all list', () => {
	const reply = node('iq', { type: 'result' }, [
		node('statuses', {}, [node('status', { id: 'm1' }), node('status', { id: 'm2' })])
	])
	assert.equal(parseChannelStatusList(reply).length, 2)
})
