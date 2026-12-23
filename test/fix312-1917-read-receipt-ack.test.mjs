// fix1917 (HB-676 addendum 191): readMessages sendOne judged only
// thenable rejection, so a port answering false/null (sync or
// async) counted the read receipt as sent with no
// receipt-failed. A false/null ack now emits receipt-failed and
// does not count; a void ack stays lawful. Fully offline.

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
		sendNode: (node) => { sent.push(node) }, // fix2002: void ack; push() number is a refused primitive ack
		sendNodeTracked: async (node) => { sent.push(node) }, // fix1983: void ack; push() number is a refused primitive ack
		creds: () => ({ me: { id: SELF } }),
		onNode: (tag, handler) => {
			if (!handlers.has(tag)) handlers.set(tag, new Set())
			handlers.get(tag).add(handler)
			return () => { handlers.get(tag).delete(handler) } // fix2024: void ack; delete() boolean is a refused primitive ack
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

const seedInbound = async (rig, id) => {
	const [settled] = rig.inject(encNode(id))
	await settled
	rig.sent.length = 0
	rig.ev.receiptFail.length = 0
}

for (const ack of [false, null]) {
	test(`fix1917: a sync sendNode ack of ${String(ack)} does not count, receipt-failed fires`, async () => {
		let refuse = false
		const rig = makeService({
			port: {
				sendNode: (node) => {
					if (refuse && node.tag === 'receipt') return ack
					rig.sent.push(node)
					return undefined
				}
			}
		})
		try {
			await seedInbound(rig, 'R1917')
			refuse = true
			assert.equal(rig.service.readMessages(PEER, ['R1917']), 0)
			assert.equal(rig.ev.receiptFail.length, 1)
		} finally {
			rig.service.dispose()
		}
	})

	test(`fix1917: an async sendNode ack of ${String(ack)} does not count, receipt-failed fires`, async () => {
		let refuse = false
		const rig = makeService({
			port: {
				sendNode: (node) => {
					if (refuse && node.tag === 'receipt') return Promise.resolve(ack)
					rig.sent.push(node)
					return undefined
				}
			}
		})
		try {
			await seedInbound(rig, 'R1917A')
			refuse = true
			assert.equal(await rig.service.readMessages(PEER, ['R1917A']), 0)
			assert.equal(rig.ev.receiptFail.length, 1)
		} finally {
			rig.service.dispose()
		}
	})
}

test('fix1917 control: void sync and async acks still count', async () => {
	const syncRig = makeService()
	try {
		await seedInbound(syncRig, 'R1917-C')
		assert.equal(syncRig.service.readMessages(PEER, ['R1917-C']), 1)
		assert.equal(syncRig.ev.receiptFail.length, 0)
	} finally {
		syncRig.service.dispose()
	}

	let asyncAck = false
	const asyncRig = makeService({
		port: {
			sendNode: (node) => {
				asyncRig.sent.push(node)
				return asyncAck ? Promise.resolve(undefined) : undefined
			}
		}
	})
	try {
		await seedInbound(asyncRig, 'R1917-CA')
		asyncAck = true
		assert.equal(await asyncRig.service.readMessages(PEER, ['R1917-CA']), 1)
		assert.equal(asyncRig.ev.receiptFail.length, 0)
	} finally {
		asyncRig.service.dispose()
	}
})
