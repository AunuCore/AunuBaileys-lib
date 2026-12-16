// Fix 3.0.26 regression tests, cluster B6-content item 47
// (HB-1082): the status-mention constructor sat DEFERRED
// although its wire facts are recorded — protocol type 25
// naming the status key, a secret-stamped notice per
// mentioned target, and the mentioned-users /
// is_status_mention stanza meta. The constructor now
// allocates (spec/content-catalog.md carries the entry and
// the golden vector).

import assert from 'node:assert/strict'
import test from 'node:test'

import { buildOutgoing, buildStatusMentionedUsersNode, relayOutgoing } from '../dist/esm/services/content.js'
import { ProtoWriter } from '../dist/esm/kernel/session/proto.js'
import { buildMessageProto, parseMessageProto } from '../dist/esm/services/message-proto.js'
import { buildStatusMentionMessage, isDeferredModernConstructor } from '../dist/esm/services/modern-constructors.js'

const STATUS_KEY = { chat: '628222@s.whatsapp.net', fromMe: true, id: 'STATUS1' }
const GOLDEN_HEX = '62260a220a1536323832323240732e77686174736170702e6e657410011a07535441545553311019'

test('HB-1082: the constructor allocates the notice content and validated mentions', () => {
	assert.equal(isDeferredModernConstructor('status-mention'), false)
	const built = buildStatusMentionMessage({
		statusKey: { chat: 'status@broadcast', id: 'STATUS1', fromMe: true },
		mentions: ['628111@s.whatsapp.net', '628111@s.whatsapp.net', '120363000000000002@g.us'],
		group: true
	})
	assert.deepEqual(built.mentions, ['628111@s.whatsapp.net', '120363000000000002@g.us'])
	assert.deepEqual(built.content, {
		statusMention: { key: { chat: 'status@broadcast', id: 'STATUS1', fromMe: true }, group: true }
	})

	assert.throws(
		() => buildStatusMentionMessage({ statusKey: STATUS_KEY, mentions: ['abc@evil.example'] }),
		(error) => error.code === 'content/modern-invalid-input'
	)
})

test('HB-1082: the notice encodes as the recorded protocol type 25 (golden vector)', () => {
	const bytes = buildMessageProto({ statusMention: { key: STATUS_KEY } })
	assert.equal(Buffer.from(bytes).toString('hex'), GOLDEN_HEX)
	assert.deepEqual(parseMessageProto(bytes).content, { statusMention: { key: STATUS_KEY } })
})

test('HB-1082: the build stamps the secret and attaches the mention meta', () => {
	const userNotice = buildOutgoing({ statusMention: { key: STATUS_KEY } })
	assert.equal(userNotice.messageSecret?.length, 32)
	assert.deepEqual(userNotice.metaNode, { tag: 'meta', attrs: { is_status_mention: 'true' }, content: [] })
	assert.equal(parseMessageProto(userNotice.protoBytes).messageSecret?.length, 32)

	const groupNotice = buildOutgoing({ statusMention: { key: STATUS_KEY, group: true } })
	assert.deepEqual(groupNotice.metaNode, { tag: 'meta', attrs: { is_group_status_mention: 'true' }, content: [] })

	const forwarded = buildOutgoing({ forward: { content: { statusMention: { key: STATUS_KEY, group: true } } } })
	assert.deepEqual(forwarded.metaNode, { tag: 'meta', attrs: { is_group_status_mention: 'true' }, content: [] })
})

test('HB-1082: the mentioned-users meta names the mentioned targets', () => {
	assert.deepEqual(buildStatusMentionedUsersNode(['628111@s.whatsapp.net', '120363000000000002@g.us', '628111@s.whatsapp.net']), {
		tag: 'meta',
		attrs: {},
		content: [
			{
				tag: 'mentioned_users',
				attrs: {},
				content: [
					{ tag: 'to', attrs: { jid: '628111@s.whatsapp.net' }, content: [] },
					{ tag: 'to', attrs: { jid: '120363000000000002@g.us' }, content: [] }
				]
			}
		]
	})
	assert.throws(() => buildStatusMentionedUsersNode([]), (error) => error.code === 'content/invalid-status-mention')
	assert.throws(() => buildStatusMentionedUsersNode(['abc@evil.example']), (error) => error.code === 'content/invalid-status-mention')
})

test('HB-1082: the notice relays, and an incomplete wire key is refused', () => {
	const relayed = relayOutgoing(buildMessageProto({ statusMention: { key: STATUS_KEY } }))
	assert.deepEqual(parseMessageProto(relayed.protoBytes).content, { statusMention: { key: STATUS_KEY } })
	assert.equal(relayed.messageSecret?.length, 32)

	const incompleteKey = new ProtoWriter().stringField(1, '628222@s.whatsapp.net').finish()
	const incomplete = new ProtoWriter().bytesField(12, new ProtoWriter().bytesField(1, incompleteKey).varintField(2, 25).finish()).finish()
	assert.throws(() => parseMessageProto(incomplete), (error) => error.code === 'content/unknown-shape')
})
