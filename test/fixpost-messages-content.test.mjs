// Fix-post regression tests, content side of the messages batch:
// HB-581 (empty citations/entities arrays are a valid no-op), HB-582
// (parseRichEdit validates like buildRichEdit: no empty target key, no
// non-rich embedded content), HB-583 (poll option list is capped in
// the shared encoder), HB-606 (a poll vote arriving in a different
// chat than the poll's is not counted). Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { ProtoWriter } from '../dist/esm/kernel/session/proto.js'
import { buildMessageProto, parseMessageProto } from '../dist/esm/services/message-proto.js'
import { MessagesService } from '../dist/esm/services/messages.js'
import { PollManager, sha256HexOf } from '../dist/esm/services/poll.js'
import { buildRichEdit, compileRichMessage, parseRichEdit } from '../dist/esm/services/rich-message.js'

const codeOf = (fn) => {
	try {
		fn()
	} catch (err) {
		return err.code
	}

	return undefined
}

// ---- HB-581 -----------------------------------------------------------------

test('HB-581: empty citations/entities arrays compile as a valid no-op', () => {
	const withEmptyCitations = compileRichMessage([{ kind: 'text', text: 'hello', citations: [] }])
	assert.ok(withEmptyCitations.content, 'citations: [] must compile')
	const withEmptyEntities = compileRichMessage([{ kind: 'text', text: 'hello', entities: [] }])
	assert.ok(withEmptyEntities.content, 'entities: [] must compile')
})

test('HB-581 control: non-empty validation still applies (valid entry passes, oversized list fails)', () => {
	assert.ok(compileRichMessage([{ kind: 'text', text: 'hello', citations: [{ startIndex: 0, endIndex: 2 }] }]).content)
	const tooMany = Array.from({ length: 65 }, () => ({ startIndex: 0, endIndex: 1 }))
	assert.equal(codeOf(() => compileRichMessage([{ kind: 'text', text: 'hello', citations: tooMany }])), 'content/rich-invalid-primitive')
})

// ---- HB-582 -----------------------------------------------------------------

const handEdit = ({ keyChat, keyId, editedBytes }) => {
	const keyBytes = new ProtoWriter().stringField(1, keyChat).stringField(3, keyId).finish()
	const protocol = new ProtoWriter().bytesField(1, keyBytes).varintField(2, 14).bytesField(14, editedBytes).finish()
	return new ProtoWriter().bytesField(12, protocol).finish()
}

test('HB-582: parseRichEdit rejects an empty target key, exactly like buildRichEdit', () => {
	assert.equal(codeOf(() => buildRichEdit({ chat: '', id: '' }, [{ kind: 'text', text: 'x' }])), 'content/rich-invalid-key', 'control: the builder rejects it')
	const richBytes = buildMessageProto(compileRichMessage([{ kind: 'text', text: 'edited' }]).content)
	assert.equal(codeOf(() => parseRichEdit(handEdit({ keyChat: '', keyId: '', editedBytes: richBytes }))), 'content/rich-invalid-key')
})

test('HB-582: parseRichEdit rejects embedded content that is not a rich message', () => {
	const plainBytes = buildMessageProto({ text: 'plain text, not rich' })
	assert.equal(
		codeOf(() => parseRichEdit(handEdit({ keyChat: '628222@s.whatsapp.net', keyId: 'MSG-1', editedBytes: plainBytes }))),
		'content/rich-edit-invalid'
	)
})

test('HB-582 control: a buildRichEdit output round-trips through parseRichEdit', () => {
	const built = buildRichEdit({ chat: '628222@s.whatsapp.net', id: 'MSG-1' }, [{ kind: 'text', text: 'edited text' }])
	const parsed = parseRichEdit(built.protoBytes)
	assert.deepEqual(parsed.key, { chat: '628222@s.whatsapp.net', id: 'MSG-1' })
	assert.ok('aiRichResponse' in parsed.content)
})

// ---- HB-583 -----------------------------------------------------------------

test('HB-583: the shared poll encoder caps the option list at 64', () => {
	const at64 = Array.from({ length: 64 }, (_, i) => `opt-${i}`)
	assert.ok(buildMessageProto({ pollCreation: { name: 'ok?', options: at64 } }).length > 0, '64 options still encode')
	const at65 = Array.from({ length: 65 }, (_, i) => `opt-${i}`)
	assert.equal(codeOf(() => buildMessageProto({ pollCreation: { name: 'big?', options: at65 } })), 'content/invalid-poll-options')
	const at5000 = Array.from({ length: 5000 }, (_, i) => `opt-${i}`)
	assert.equal(codeOf(() => buildMessageProto({ pollCreation: { name: 'huge?', options: at5000 } })), 'content/invalid-poll-options')
	const parsed = parseMessageProto(buildMessageProto({ pollCreation: { name: 'ok?', options: at64 } }))
	assert.equal(parsed.content.pollCreation.options.length, 64)
})

// ---- HB-606 -----------------------------------------------------------------

const ME_JID = '628111@s.whatsapp.net'
const VOTER = '628222@s.whatsapp.net'
const GROUP = '120363001@g.us'

const stubSignal = {
	async encryptForPeer(_peerId, proto) {
		return { kind: 'msg', body: proto }
	},

	async decryptFromPeer(_peerId, _kind, body) {
		return body
	},

	async decryptFromGroup() {
		throw new Error('unused')
	},

	async processPeerBundle() {},
	async createGroupSession() {
		throw new Error('unused')
	},

	async processGroupDistribution() {},
	async encryptForGroup() {
		throw new Error('unused')
	},
	// HB-789 add. 3: the constructor now requires the full
	// receive surface too; complete the stub (unused here).
	async resetPeer() {},
	async ownPreKeyBundle() {
		const pub = (fill) => {
			const out = new Uint8Array(33)
			out[0] = 5
			out.fill(fill, 1)
			return out
		}

		return {
			signedPreKey: { keyId: 1, keyPair: { publicKey: pub(7), privateKey: new Uint8Array(32).fill(8) }, signature: new Uint8Array(64).fill(9) },
			preKeys: [{ keyId: 2, keyPair: { publicKey: pub(10), privateKey: new Uint8Array(32).fill(11) } }]
		}
	},
	async identityKeyPair() {
		const out = new Uint8Array(33)
		out[0] = 5
		out.fill(12, 1)
		return { publicKey: out, privateKey: new Uint8Array(32).fill(13) }
	},
	async registrationId() {
		return 4242
	}
}

class FakePort {
	constructor() {
		this.signal = stubSignal
		this.identity = new IdentityMap()
		this.sent = []
		this.handlers = new Map()
	}

	sendNode(node) {
		this.sent.push(node)
	}

	async query() {
		throw new Error('unused')
	}

	onNode(tag, handler) {
		let set = this.handlers.get(tag)
		if (!set) {
			set = new Set()
			this.handlers.set(tag, set)
		}

		set.add(handler)
		return () => set.delete(handler)
	}

	state() {
		return 'registered'
	}

	creds() {
		return { me: { id: ME_JID } }
	}
}

test('HB-606: a vote delivered in a different chat than the poll is not counted', () => {
	const port = new FakePort()
	const bus = new TypedBus()
	const service = new MessagesService(port, bus, { sleep: async () => {} })
	service.start()
	const pm = new PollManager(service)
	const secret = new Uint8Array(32).fill(9)
	pm.registerPoll({ id: 'POLL-1', chatId: GROUP, name: 'Makan apa?', options: ['Nasi', 'Mie'], secret, creatorJid: ME_JID })

	const voteFor = (chatOfKey) => {
		const enc = pm.encryptVote([sha256HexOf('Nasi')], 'POLL-1', VOTER, ME_JID, secret)
		return { pollVote: { pollKey: { chat: chatOfKey, id: 'POLL-1', fromMe: true }, encPayload: enc.encPayload, encIv: enc.encIv } }
	}
	const deliver = (chatId, content) =>
		service.onContent({ message: { id: 'V1', chatId, from: VOTER, fromMe: false, content, timestamp: Date.now() }, parsed: { content } })

	deliver(VOTER, voteFor(VOTER))
	assert.equal(pm.getResults('POLL-1')?.totalVoters, 0, 'a vote arriving in a DM must not count into the group poll')

	deliver(GROUP, voteFor(GROUP))
	assert.equal(pm.getResults('POLL-1')?.totalVoters, 1, 'control: a vote in the poll chat counts')
	assert.equal(pm.getResults('POLL-1')?.counts.Nasi, 1)
	service.dispose()
})
