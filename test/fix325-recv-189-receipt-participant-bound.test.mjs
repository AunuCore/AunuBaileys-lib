// Fix 3.0.25 regression tests — HB-723 addendum 10:
// receipt and media-retry participants were surfaced on
// the strength of their digit shape alone. On a 1:1
// chat the only possible authors are the chat peer and
// ourselves, so a third-party participant is a false
// attribution the stanza crafted — it rode out verbatim
// into the host's receipt update. Participants on
// user chats now bind to the chat's address forms (or
// ourselves); group and broadcast chats keep the digit
// binding. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'

const SELF = '628111@s.whatsapp.net'
const PEER = '628222@s.whatsapp.net'
const THIRD = '628333@s.whatsapp.net'
const GROUP = '120363001@g.us'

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

const makeService = () => {
	const signal = {
		encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([1]) }),
		encryptForGroup: async () => new Uint8Array([1]),
		createGroupSession: async () => ({ keyId: 1, distributionMessage: new Uint8Array([1]) }),
		processPeerBundle: async () => {},
		decryptFromPeer: async () => buildMessageProto({ text: 'hi' }),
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
	const ev = { receipts: [] }
	bus.on('message-receipt.update', (event) => ev.receipts.push(event.receipts[0]))
	const service = new MessagesService(port, bus, { sleep: async () => {}, store: new MemoryMessageStore(), lockTimeoutMs: 50 })
	service.start()
	return { port, ev, service }
}

test('HB-723 add. 10: a third-party participant on a 1:1 receipt is not surfaced', async () => {
	const s = makeService()
	s.port.inject({ tag: 'receipt', attrs: { from: PEER, id: 'M1', type: 'read', participant: THIRD }, content: [] })
	await waitFor(() => s.ev.receipts.length === 1, 'receipt surfaces')
	assert.equal(s.ev.receipts[0].participant, undefined)
	s.service.dispose()
})

test('HB-723 add. 10 control: the chat peer as participant still surfaces', async () => {
	const s = makeService()
	s.port.inject({ tag: 'receipt', attrs: { from: PEER, id: 'M2', type: 'read', participant: PEER }, content: [] })
	await waitFor(() => s.ev.receipts.length === 1, 'receipt surfaces')
	assert.equal(s.ev.receipts[0].participant, PEER)
	s.service.dispose()
})

test('HB-723 add. 10 control: a group receipt keeps its member participant', async () => {
	const s = makeService()
	s.port.inject({ tag: 'receipt', attrs: { from: GROUP, id: 'M3', type: 'read', participant: THIRD }, content: [] })
	await waitFor(() => s.ev.receipts.length === 1, 'receipt surfaces')
	assert.equal(s.ev.receipts[0].participant, THIRD)
	s.service.dispose()
})
