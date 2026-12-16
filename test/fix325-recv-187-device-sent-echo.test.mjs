// Fix 3.0.25 regression tests — HB-1057 addendum 3:
// an own-device echo (a deviceSentMessage wrapper from
// our own account) committed into our own chat instead
// of the destination chat the wrapper names. The stanza
// arrives from ourselves with no recipient attribute, so
// the commit chat fell back to the stanza chat (us);
// the wrapper's destinationJid is the conversation the
// message belongs to. The commit chat now refines to
// the wrapper destination for a self echo in a direct
// chat. Fully offline.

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

const makeService = (plaintext) => {
	const signal = {
		encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([1]) }),
		encryptForGroup: async () => new Uint8Array([1]),
		createGroupSession: async () => ({ keyId: 1, distributionMessage: new Uint8Array([1]) }),
		processPeerBundle: async () => {},
		decryptFromPeer: async () => plaintext,
		decryptFromGroup: async () => plaintext,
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
	const ev = { upsert: [] }
	bus.on('messages.upsert', (event) => ev.upsert.push(event.message))
	const service = new MessagesService(port, bus, { sleep: async () => {}, store: new MemoryMessageStore(), lockTimeoutMs: 50 })
	service.start()
	return { port, ev, service }
}

// deviceSentMessage (field 31): destinationJid 1, message 2.
const deviceSentProto = (destinationJid, inner) =>
	new ProtoWriter().bytesField(31, new ProtoWriter().stringField(1, destinationJid).bytesField(2, inner).finish()).finish()

test('HB-1057 add. 3: a self echo commits into the wrapper destination chat, not our own', async () => {
	const s = makeService(deviceSentProto(PEER, buildMessageProto({ text: 'sent from my phone' })))
	s.port.inject({
		tag: 'message',
		attrs: { from: SELF, id: 'E1' },
		content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: new Uint8Array([9, 9]) }]
	})
	await waitFor(() => s.ev.upsert.length === 1, 'echo commits')
	assert.equal(s.ev.upsert[0].chatId, PEER)
	assert.equal(s.ev.upsert[0].fromMe, true)
	s.service.dispose()
})

test('HB-1057 add. 3 control: a peer message still commits into the peer chat', async () => {
	const s = makeService(buildMessageProto({ text: 'hi' }))
	s.port.inject({
		tag: 'message',
		attrs: { from: PEER, id: 'P1' },
		content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: new Uint8Array([9, 9]) }]
	})
	await waitFor(() => s.ev.upsert.length === 1, 'peer message commits')
	assert.equal(s.ev.upsert[0].chatId, PEER)
	assert.equal(s.ev.upsert[0].fromMe, false)
	s.service.dispose()
})
