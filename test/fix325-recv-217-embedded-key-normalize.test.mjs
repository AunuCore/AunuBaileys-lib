// Fix 3.0.25 regression tests — HB-1034 addendum 4:
// embedded message keys (reaction, delete, pin, poll
// vote, edit) arrive in the SENDER's perspective —
// {chat: <us>, fromMe: true} for a peer acting on our
// message — and were committed verbatim. A peer's
// reaction to our message stored a key naming our own
// chat as the target chat with fromMe true, and a
// forged delete could name our message id in
// sender-perspective form and pass the author check
// against the wrong record. Embedded keys now
// normalize into our perspective before commit, and a
// delete additionally binds to the stored record's
// author. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { ProtoWriter } from '../dist/esm/kernel/session/index.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'

const SELF = '628111@s.whatsapp.net'
const PEER = '628222@s.whatsapp.net'

const settle = (ms = 60) => new Promise((resolve) => setTimeout(resolve, ms))
const waitFor = async (predicate, label) => {
	for (let i = 0; i < 200; i++) {
		if (predicate()) {
			return
		}

		await settle(10)
	}

	throw new Error(`timed out waiting for ${label}`)
}

const pub = (fill) => {
	const out = new Uint8Array(33)
	out[0] = 5
	out.fill(fill, 1)
	return out
}
const goodBundle = () => ({
	signedPreKey: { keyId: 1, keyPair: { publicKey: pub(7) }, signature: new Uint8Array(64).fill(9) },
	preKeys: [{ keyId: 2, keyPair: { publicKey: pub(10) } }]
})

const makeService = (plaintextOf) => {
	const signal = {
		encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([1]) }),
		encryptForGroup: async () => new Uint8Array([1]),
		createGroupSession: async () => ({ keyId: 1, distributionMessage: new Uint8Array([1]) }),
		processPeerBundle: async () => {},
		decryptFromPeer: async (peerId, body) => plaintextOf(body),
		decryptFromGroup: async () => buildMessageProto({ text: 'g' }),
		processGroupDistribution: async () => {},
		resetPeer: async () => {},
		ownPreKeyBundle: async () => goodBundle(),
		identityKeyPair: async () => ({ publicKey: pub(12) }),
		registrationId: async () => 4242,
		peerSessionInfo: async () => undefined
	}
	const port = {
		signal,
		identity: new IdentityMap(),
		sent: [],
		handlers: new Map(),
		sendNode(node) {
			this.sent.push(node)
		},
		onNode(tag, handler) {
			if (!this.handlers.has(tag)) {
				this.handlers.set(tag, new Set())
			}

			this.handlers.get(tag).add(handler)
			return () => this.handlers.get(tag).delete(handler)
		},
		creds: () => ({ me: { id: SELF } }),
		inject(node) {
			const results = []
			for (const handler of [...(this.handlers.get(node.tag) ?? [])]) {
				results.push(handler(node))
			}

			return results
		}
	}
	const bus = new TypedBus()
	const ev = { upsert: [], deletes: [] }
	bus.on('messages.upsert', (event) => ev.upsert.push(event.message))
	bus.on('messages.delete', (event) => ev.deletes.push(event))
	const store = new MemoryMessageStore()
	const service = new MessagesService(port, bus, { sleep: async () => {}, store, lockTimeoutMs: 50 })
	service.start()
	return { port, ev, service, store }
}

const keyBytes = ({ chat, fromMe, id, participant }) => {
	const writer = new ProtoWriter().stringField(1, chat)
	if (fromMe !== undefined) {
		writer.boolField(2, fromMe)
	}

	writer.stringField(3, id)
	if (participant !== undefined) {
		writer.stringField(4, participant)
	}

	return writer.finish()
}

const reactionProto = (key) => new ProtoWriter().bytesField(46, new ProtoWriter().bytesField(1, keyBytes(key)).stringField(2, '👍').finish()).finish()
const deleteProto = (key) => new ProtoWriter().bytesField(12, new ProtoWriter().bytesField(1, keyBytes(key)).varintField(2, 0).finish()).finish()

const peerNode = (id, marker) => ({
	tag: 'message',
	attrs: { from: PEER, id },
	content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: new Uint8Array([marker]) }]
})

test('HB-1034 add. 4: a peer reaction to our message commits with the key in our perspective', async () => {
	const s = makeService(() => reactionProto({ chat: SELF, fromMe: true, id: 'M1' }))
	s.port.inject(peerNode('R1', 1))
	await waitFor(() => s.ev.upsert.length === 1, 'reaction commits')
	const key = s.ev.upsert[0].content.reaction.key
	assert.equal(key.chat, PEER)
	assert.equal(key.fromMe, false)
	assert.equal(key.participant, PEER)
	assert.equal(key.id, 'M1')
	s.service.dispose()
})

test('HB-1034 add. 4: a forged delete naming our message in sender perspective is refused', async () => {
	const s = makeService(() => deleteProto({ chat: PEER, fromMe: false, id: 'M1' }))
	s.store.upsert(PEER, { id: 'M1', chatId: PEER, fromMe: true, from: SELF, timestamp: 1, content: { text: 'ours' } })
	s.port.inject(peerNode('D1', 1))
	await settle(150)
	// The delete message itself commits like any message;
	// the delete EFFECT (the messages.delete event a host
	// acts on) is what the author binding refuses.
	assert.equal(s.ev.deletes.length, 0)
	s.service.dispose()
})

test('HB-1034 add. 4 control: a peer deleting their own message still lands', async () => {
	const s = makeService(() => deleteProto({ chat: SELF, fromMe: true, id: 'M2' }))
	s.store.upsert(PEER, { id: 'M2', chatId: PEER, fromMe: false, from: PEER, timestamp: 1, content: { text: 'theirs' } })
	s.port.inject(peerNode('D2', 1))
	await waitFor(() => s.ev.deletes.length === 1, 'legit delete lands')
	assert.equal(s.ev.deletes[0].keys[0].id, 'M2')
	s.service.dispose()
})
