// fix310-1682-mentioned-users-builder-gate.test.mjs
// HB-858 addendum 28 (fix1682, batch 3.1.0 item 14):
// buildStatusMentionedUsersNode documented send-gate parity but
// validated only the address class, so ghost mentions the send
// gate refuses (user 0, over-cap digit segments, unkeyable
// devices, three-segment or device-suffixed groups) entered
// the <mentioned_users> node verbatim, and hosted/plain twins
// of one account became two <to> entries. The builder now
// takes the send gate's digit binding and dedupes on the
// folded canonical identity, emitting the first canonical
// spelling.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { buildStatusMentionedUsersNode } from '../dist/esm/services/content.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MessagesService } from '../dist/esm/services/messages.js'

const targetsOf = (node) => node.content[0].content.map((t) => t.attrs.jid)
const refused = (mentions) => {
	assert.throws(
		() => buildStatusMentionedUsersNode(mentions),
		(error) => error.code === 'content/invalid-status-mention',
		`mentions refused: ${JSON.stringify(mentions)}`
	)
}

test('HB-858 addendum 28: the mentioned-users builder takes the send gate digit binding', () => {
	assert.deepEqual(targetsOf(buildStatusMentionedUsersNode(['628111@s.whatsapp.net', '628111@s.whatsapp.net'])), [
		'628111@s.whatsapp.net'
	])
	assert.deepEqual(targetsOf(buildStatusMentionedUsersNode(['628111:5@s.whatsapp.net'])), ['628111:5@s.whatsapp.net'])
	assert.deepEqual(targetsOf(buildStatusMentionedUsersNode(['120363000000000002@g.us'])), ['120363000000000002@g.us'])
	assert.deepEqual(targetsOf(buildStatusMentionedUsersNode(['120363000000000002:0@g.us'])), ['120363000000000002@g.us'])
	assert.deepEqual(targetsOf(buildStatusMentionedUsersNode(['00628111@s.whatsapp.net'])), ['628111@s.whatsapp.net'])

	refused(['0@s.whatsapp.net'])
	refused(['628111:999@s.whatsapp.net'])
	refused(['1-2-3@g.us'])
	refused(['120363000000000002:5@g.us'])
	refused([`${'6'.repeat(40)}@s.whatsapp.net`])
	refused([`${'6'.repeat(300)}@s.whatsapp.net`])
	refused(['628111@newsletter'])
	refused(['abc@evil.example'])
})

test('HB-858 addendum 28: hosted/plain twins fold to one target, first canonical spelling emitted', () => {
	assert.deepEqual(targetsOf(buildStatusMentionedUsersNode(['628111@hosted', '628111@s.whatsapp.net'])), ['628111@hosted'])
	assert.deepEqual(targetsOf(buildStatusMentionedUsersNode(['628111@s.whatsapp.net', '628111@hosted'])), [
		'628111@s.whatsapp.net'
	])
	assert.deepEqual(targetsOf(buildStatusMentionedUsersNode(['628111:5@s.whatsapp.net', '628111@s.whatsapp.net'])), [
		'628111:5@s.whatsapp.net'
	])
	assert.deepEqual(targetsOf(buildStatusMentionedUsersNode(['628111@hosted.lid', '628111@lid'])), ['628111@hosted.lid'])
	assert.deepEqual(targetsOf(buildStatusMentionedUsersNode(['628111@lid', '628111@s.whatsapp.net'])), [
		'628111@lid',
		'628111@s.whatsapp.net'
	])
})

test('HB-858 addendum 28: the send path and the builder agree on ghost mentions', async () => {
	const bus = new TypedBus()
	const sent = []
	const signal = {
		encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([1]) }),
		encryptForGroup: async () => new Uint8Array([1]),
		createGroupSession: async () => ({ distributionMessage: new Uint8Array([1]), keyId: 7 }),
		processPeerBundle: async () => {},
		decryptFromPeer: async () => buildMessageProto({ text: 'halo' }),
		decryptFromGroup: async () => buildMessageProto({ text: 'halo' }),
		processGroupDistribution: async () => {},
		resetPeer: async () => {},
		ownPreKeyBundle: async () => ({}),
		identityKeyPair: async () => ({}),
		registrationId: async () => 1,
		peerSessionInfo: async () => undefined
	}
	const svc = new MessagesService(
		{
			signal,
			identity: { pnFor: () => undefined, lidFor: () => undefined, linkAltClaim: () => false },
			sendNode: (n) => {
				sent.push(n)
			},
			query: async () => ({ tag: 'iq', attrs: { type: 'result' }, content: [] }),
			onNode: () => () => {},
			creds: () => ({ me: { id: '628111@s.whatsapp.net' } })
		},
		bus,
		{ sleep: async () => {}, now: () => 1700000000000 }
	)
	svc.start()
	try {
		await assert.rejects(
			svc.send('status@broadcast', { text: 'status' }, { statusAudience: ['628222@s.whatsapp.net'], statusMentions: ['0@s.whatsapp.net'] }),
			(error) => error.code === 'messages/invalid-input'
		)
		assert.equal(sent.length, 0, 'the ghost mention frames nothing')

		await svc.send(
			'status@broadcast',
			{ text: 'status' },
			{ statusAudience: ['628222@s.whatsapp.net'], statusMentions: ['628333@hosted', '628333@s.whatsapp.net'] }
		)
		const frame = sent.find((n) => n.tag === 'message')
		const meta = frame?.content?.find((c) => c.tag === 'meta' && Array.isArray(c.content) && c.content[0]?.tag === 'mentioned_users')
		assert.deepEqual(meta.content[0].content.map((t) => t.attrs.jid), ['628333@hosted'], 'the send path emits one folded target')
	} finally {
		svc.dispose()
	}
})
