// fix1920 (HB-737 addendum 15): the duplicate-id guard read a
// false/null store load as absence and framed a second message
// under a committed id. On the guard path a false/null load is
// now a lookup failure (messages/store-lookup-failed, no frame);
// undefined stays a lawful absence. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { ProtoWriter } from '../dist/esm/kernel/session/index.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'

const SELF = '628111@s.whatsapp.net'
const PEER = '628222@s.whatsapp.net'

const keyShareProtoBytes = () => {
	const keyIdMessage = new ProtoWriter().bytesField(1, Buffer.from('appstate-key-1', 'utf8')).finish()
	const keyDataMessage = new ProtoWriter().bytesField(1, Buffer.alloc(32, 0x2a)).varintField(3, 1765000000).finish()
	const key = new ProtoWriter().bytesField(1, keyIdMessage).bytesField(2, keyDataMessage).finish()
	const share = new ProtoWriter().bytesField(1, key).finish()
	const protocol = new ProtoWriter().varintField(2, 7).bytesField(7, share).finish()
	return new ProtoWriter().bytesField(12, protocol).finish()
}

const makeService = (opts = {}) => {
	const signal = {
		encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([1]) }),
		encryptForGroup: async () => new Uint8Array([1]),
		createGroupSession: async () => ({ keyId: 1, distributionMessage: new Uint8Array([1]) }),
		rotateGroupSession: async () => ({ keyId: 2, distributionMessage: new Uint8Array([2]) }),
		processPeerBundle: async () => {},
		decryptFromPeer: async () => buildMessageProto({ text: 'hi' }),
		decryptFromGroup: async () => buildMessageProto({ text: 'hi' }),
		processGroupDistribution: async () => {},
		resetPeer: async () => {},
		ownPreKeyBundle: async () => ({}),
		identityKeyPair: async () => ({}),
		registrationId: async () => 4242,
		peerSessionInfo: async () => undefined,
		...(opts.signal ?? {})
	}
	const sent = []
	const handlers = new Map()
	const port = {
		signal,
		identity: new IdentityMap(),
		sendNode: (node) => { sent.push(node) }, // fix1983: void ack (push number is a refused primitive ack)
		sendNodeTracked: async (node) => { sent.push(node) }, // fix1983: void ack (push number is a refused primitive ack)
		creds: () => ({ me: { id: SELF } }),
		onNode: (tag, handler) => {
			if (!handlers.has(tag)) handlers.set(tag, new Set())
			handlers.get(tag).add(handler)
			return () => { handlers.get(tag).delete(handler) } // fix2024: void ack (delete boolean is a refused primitive ack)
		},
		query: async () => ({ tag: 'iq', attrs: { type: 'result' }, content: [] }),
		...(opts.port ?? {})
	}
	const bus = new TypedBus()
	const ev = { commitFail: [], decryptFail: [], upserts: [], receiptFail: [] }
	bus.on('messages.commit-failed', (event) => ev.commitFail.push(event))
	bus.on('messages.decrypt-failure', (event) => ev.decryptFail.push(event))
	bus.on('messages.upsert', (event) => ev.upserts.push(event))
	bus.on('messages.receipt-failed', (event) => ev.receiptFail.push(event))
	const service = new MessagesService(port, bus, {
		sleep: async () => {},
		store: opts.store ?? new MemoryMessageStore()
	})
	service.start()
	const inject = (node) => [...(handlers.get(node.tag) ?? [])].map((handler) => handler(node))
	return { service, sent, ev, inject }
}

const encNode = (id) => ({
	tag: 'message',
	attrs: { from: PEER, id },
	content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: new Uint8Array([9, 9, 9]) }]
})
const deliveryReceipts = (sent) => sent.filter((node) => node.tag === 'receipt' && node.attrs?.type === undefined)
const retryReceipts = (sent) => sent.filter((node) => node.tag === 'receipt' && node.attrs?.type === 'retry')

const framesTo = (sent, id) => sent.filter((node) => node.tag === 'message' && node.attrs?.id === id)

for (const answer of [false, null]) {
	test(`fix1920: a store load answer of ${String(answer)} refuses store-lookup-failed, no frame`, async () => {
		const inner = new MemoryMessageStore()
		let poisoned = false
		const store = {
			upsert: (chatId, message) => inner.upsert(chatId, message),
			get: (chatId, id) => (poisoned ? answer : inner.get(chatId, id)),
			getInbound: (chatId, id) => (poisoned ? answer : inner.getInbound(chatId, id))
		}
		const rig = makeService({ store })
		try {
			await rig.service.send(PEER, { text: 'halo' }, { messageId: 'DUP1920' })
			assert.equal(framesTo(rig.sent, 'DUP1920').length, 1)
			poisoned = true
			await assert.rejects(
				rig.service.send(PEER, { text: 'lain' }, { messageId: 'DUP1920' }),
				(err) => err.code === 'messages/store-lookup-failed'
			)
			assert.equal(framesTo(rig.sent, 'DUP1920').length, 1, 'no second frame behind the failed lookup')
		} finally {
			rig.service.dispose()
		}
	})
}

test('fix1920 control: an undefined load stays absence and the send departs', async () => {
	const rig = makeService()
	try {
		const sentMessage = await rig.service.send(PEER, { text: 'halo' }, { messageId: 'DUP1920-C' })
		assert.equal(sentMessage.id, 'DUP1920-C')
		assert.equal(framesTo(rig.sent, 'DUP1920-C').length, 1)
	} finally {
		rig.service.dispose()
	}
})
