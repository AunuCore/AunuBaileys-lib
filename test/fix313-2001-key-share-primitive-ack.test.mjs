// fix2001 (HB-676 addendum 212): the app-state key-share
// branch refused only a false/null ack, so a primitive,
// array, or object ack committed the marker and acked the
// stanza, losing the share with no redelivery. Only a void
// ack is lawful now. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { ACK_DECLINED } from '../dist/esm/client/index.js'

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
		sendNode: (node) => sent.push(node),
		sendNodeTracked: async (node) => { sent.push(node) },
		creds: () => ({ me: { id: SELF } }),
		onNode: (tag, handler) => {
			if (!handlers.has(tag)) handlers.set(tag, new Set())
			handlers.get(tag).add(handler)
			return () => { handlers.get(tag).delete(handler) }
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

for (const [label, ack] of [['zero', 0], ['empty-string', ''], ['err-string', 'ERR'], ['true', true], ['nan', Number.NaN], ['array', []], ['object', {}]]) {
	test(`fix2001: a key-share ack of ${label} declines the ack, no commit`, async () => {
		const rig = makeService({
			signal: { decryptFromPeer: async () => keyShareProtoBytes() },
			port: { noteAppStateSyncKeyShare: async () => ack }
		})
		try {
			const [settled] = rig.inject(encNode('K1916'))
			assert.equal(await settled, ACK_DECLINED)
			assert.equal(rig.ev.commitFail.length, 1)
			assert.equal(rig.ev.commitFail[0].code, 'messages/commit-failed')
			assert.equal(deliveryReceipts(rig.sent).length, 0, 'no delivery receipt behind a refused share')
		} finally {
			rig.service.dispose()
		}
	})
}

test('fix2001 control: a void key-share ack commits and acks', async () => {
	const rig = makeService({
		signal: { decryptFromPeer: async () => keyShareProtoBytes() },
		port: { noteAppStateSyncKeyShare: async () => undefined }
	})
	try {
		const [settled] = rig.inject(encNode('K1916-C'))
		assert.equal(await settled, undefined)
		assert.equal(rig.ev.commitFail.length, 0)
		assert.equal(deliveryReceipts(rig.sent).length, 1)
	} finally {
		rig.service.dispose()
	}
})
