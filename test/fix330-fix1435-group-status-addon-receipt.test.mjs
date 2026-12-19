// fix1435 (HB-795 addendum 89): the second recorded
// group-status refinement — add-on/protocol shapes travel
// UNWRAPPED under the is_group_status meta alone (judged
// through forward layers), the message context info stays
// outside the wrapper, a plain conversation becomes an
// extended text inside the wrapper, and a group-status
// stanza is answered with the `status` receipt class.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { readProtoFields } from '../dist/esm/kernel/session/proto.js'
import { buildMessageProto, parseMessageProto } from '../dist/esm/services/message-proto.js'
import { buildOutgoing, withGroupStatus } from '../dist/esm/services/content.js'
import { MessagesService } from '../dist/esm/services/messages.js'

const fieldsOf = (bytes) => readProtoFields(bytes).map((f) => f.field)
const GROUP = '120363000000000000@g.us'
const PEER = '628222@s.whatsapp.net'
const ME = '628111@s.whatsapp.net'
const KEY = { chat: GROUP, id: 'GS1', fromMe: false, participant: PEER }

test('fix1435: add-on shapes encode unwrapped under the meta alone', () => {
	const addons = [
		{ reaction: { key: KEY, text: 'ok', groupStatus: true } },
		{ pin: { key: KEY, type: 'pin', groupStatus: true } },
		{ pollVote: { pollKey: KEY, encPayload: new Uint8Array([1]), encIv: new Uint8Array([2]), groupStatus: true } },
		{ secretEncryptedMessage: { targetMessageKey: KEY, encPayload: new Uint8Array([1]), encIv: new Uint8Array([2]), secretEncType: 2, groupStatus: true } },
		{ senderKeyDistribution: { groupId: GROUP, distribution: new Uint8Array([1, 2]), groupStatus: true } },
		{ delete: { key: KEY, groupStatus: true } }
	]
	for (const content of addons) {
		const bytes = buildMessageProto(content)
		assert.ok(!fieldsOf(bytes).includes(103), `${Object.keys(content)[0]} must not be wrapped`)
		const built = buildOutgoing(content)
		assert.equal(built.metaNode?.attrs?.is_group_status, 'true', `${Object.keys(content)[0]} still carries the meta`)
	}
})

test('fix1435: the add-on verdict sees through a forward layer', () => {
	const forwardedAddon = { forward: { content: { reaction: { key: KEY, text: 'ok' } }, groupStatus: true } }
	assert.ok(!fieldsOf(buildMessageProto(forwardedAddon)).includes(103), 'a forwarded reaction stays unwrapped')
	assert.equal(buildOutgoing(forwardedAddon).metaNode?.attrs?.is_group_status, 'true')

	const forwardedPost = { forward: { content: { extendedText: { text: 'post' } }, groupStatus: true } }
	assert.deepEqual(fieldsOf(buildMessageProto(forwardedPost)), [103], 'a forwarded post still wraps')
})

test('fix1435: a plain conversation becomes an extended text inside the wrapper', () => {
	const bytes = buildMessageProto(withGroupStatus({ text: 'halo' }))
	assert.deepEqual(fieldsOf(bytes), [103])
	const inner = readProtoFields(readProtoFields(bytes)[0].bytes)[0].bytes
	assert.deepEqual(fieldsOf(inner), [6], 'the conversation rides as extendedText, never field 1')
	assert.deepEqual(parseMessageProto(bytes).content, { extendedText: { text: 'halo', groupStatus: true } })
})

test('fix1435: the message context info stays outside the wrapper', () => {
	const secret = new Uint8Array(32).fill(7)
	const bytes = buildMessageProto({ extendedText: { text: 's', groupStatus: true } }, { messageSecret: secret })
	assert.deepEqual(fieldsOf(bytes), [103, 35], 'field 35 sits beside the wrapper, not inside it')
	const inner = readProtoFields(readProtoFields(bytes)[0].bytes)[0].bytes
	assert.ok(!fieldsOf(inner).includes(35), 'the inner message carries no message context info')
	assert.deepEqual(parseMessageProto(bytes).messageSecret, secret, 'the outer stamp still parses')
})

const makeSvc = () => {
	const bus = new TypedBus()
	const handlers = new Map()
	const sent = []
	const signal = {
		encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([1]) }),
		encryptForGroup: async () => new Uint8Array([1]),
		createGroupSession: async () => ({ distributionMessage: new Uint8Array([1]), keyId: 7 }),
		processPeerBundle: async () => {},
		decryptFromPeer: async () => buildMessageProto({ text: 'halo' }),
		decryptFromGroup: async () => buildMessageProto({ extendedText: { text: 'status post', groupStatus: true } }),
		processGroupDistribution: async () => {},
		resetPeer: async () => {},
		ownPreKeyBundle: async () => ({}),
		identityKeyPair: async () => ({}),
		registrationId: async () => 4242,
		peerSessionInfo: async () => undefined
	}
	const port = {
		signal,
		identity: { pnFor: () => undefined, lidFor: () => undefined, linkAltClaim: () => false },
		sendNode: (n) => sent.push(n),
		query: async () => ({ tag: 'iq', attrs: { type: 'result' }, content: [] }),
		onNode: (tag, handler) => {
			if (!handlers.has(tag)) handlers.set(tag, new Set())
			handlers.get(tag).add(handler)
			return () => handlers.get(tag).delete(handler)
		},
		creds: () => ({ me: { id: ME } })
	}
	const svc = new MessagesService(port, bus, { sleep: async () => {}, now: () => 1700000000000 })
	svc.start()
	const inject = async (stanza) => {
		let result
		for (const h of [...(handlers.get(stanza.tag) ?? [])]) result = await h(stanza)
		return result
	}
	return { svc, sent, inject }
}

const groupStanza = (id, groupStatus) => ({
	tag: 'message',
	attrs: { from: GROUP, participant: PEER, id, type: 'text' },
	content: [
		{ tag: 'enc', attrs: { type: 'skmsg' }, content: new Uint8Array([9]) },
		...(groupStatus ? [{ tag: 'meta', attrs: { is_group_status: 'true' }, content: [] }] : [])
	]
})

test('fix1435: a group-status stanza is answered with the status receipt class', async () => {
	const h = makeSvc()
	try {
		await h.inject(groupStanza('GS-R1', true))
		const receipts = h.sent.filter((n) => n.tag === 'receipt' && n.attrs?.id === 'GS-R1')
		assert.equal(receipts.length, 1, 'exactly one delivery receipt leaves')
		assert.equal(receipts[0].attrs.type, 'status', 'the receipt class is status')
		assert.equal(receipts[0].attrs.participant, PEER)
	} finally {
		h.svc.dispose()
	}
})

test('fix1435 control: an ordinary group stanza keeps the plain delivery receipt', async () => {
	const h = makeSvc()
	try {
		await h.inject(groupStanza('GS-R2', false))
		const receipts = h.sent.filter((n) => n.tag === 'receipt' && n.attrs?.id === 'GS-R2')
		assert.equal(receipts.length, 1)
		assert.equal(receipts[0].attrs.type, undefined, 'no status class without the group-status meta')
	} finally {
		h.svc.dispose()
	}
})
