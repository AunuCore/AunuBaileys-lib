// fix1918 (HB-609 addendum 157): a decrypt provider answering
// false/null/undefined fed the proto parse and took the
// parse-failure verdict (success accounting, no strike, no
// retry receipt) for a message that never decrypted. Non-bytes
// plaintext now takes the decrypt-failed verdict with its
// bundled retry receipt; garbage bytes keep the parse verdict.
// Fully offline.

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
		sendNode: (node) => sent.push(node),
		sendNodeTracked: async (node) => sent.push(node),
		creds: () => ({ me: { id: SELF } }),
		onNode: (tag, handler) => {
			if (!handlers.has(tag)) handlers.set(tag, new Set())
			handlers.get(tag).add(handler)
			return () => handlers.get(tag).delete(handler)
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

const pub = (fill) => {
	const out = new Uint8Array(33)
	out[0] = 5
	out.fill(fill, 1)
	return out
}
const bundleSignal = {
	ownPreKeyBundle: async () => ({
		signedPreKey: { keyId: 1, keyPair: { publicKey: pub(7), privateKey: new Uint8Array(32).fill(8) }, signature: new Uint8Array(64).fill(9) },
		preKeys: [{ keyId: 2, keyPair: { publicKey: pub(10), privateKey: new Uint8Array(32).fill(11) } }]
	}),
	identityKeyPair: async () => ({ publicKey: pub(12), privateKey: new Uint8Array(32).fill(13) })
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 40))

for (const answer of [false, null, undefined]) {
	test(`fix1918: a decrypt answer of ${String(answer)} is decrypt-failed with a retry receipt`, async () => {
		const rig = makeService({ signal: { ...bundleSignal, decryptFromPeer: async () => answer } })
		try {
			const [settled] = rig.inject(encNode('D1918'))
			await settled
			await settle()
			assert.equal(rig.ev.decryptFail.length, 1)
			assert.equal(rig.ev.decryptFail[0].code, 'signal/decrypt-failed')
			assert.equal(retryReceipts(rig.sent).length, 1, 'the bundled retry receipt departs')
			assert.equal(deliveryReceipts(rig.sent).length, 0)
			assert.equal(rig.ev.upserts.length, 0)
		} finally {
			rig.service.dispose()
		}
	})
}

test('fix1918 control: garbage bytes keep the parse verdict, valid plaintext commits', async () => {
	const garbage = makeService({ signal: { decryptFromPeer: async () => new Uint8Array([0xff, 0xff, 0xff]) } })
	try {
		const [settled] = garbage.inject(encNode('D1918-G'))
		await settled
		assert.equal(garbage.ev.decryptFail.length, 1)
		assert.notEqual(garbage.ev.decryptFail[0].code, 'signal/decrypt-failed')
		assert.equal(retryReceipts(garbage.sent).length, 0, 'a parse failure draws no retry receipt')
	} finally {
		garbage.service.dispose()
	}

	const valid = makeService()
	try {
		const [settled] = valid.inject(encNode('D1918-V'))
		await settled
		assert.equal(valid.ev.upserts.length, 1)
		assert.equal(deliveryReceipts(valid.sent).length, 1)
	} finally {
		valid.service.dispose()
	}
})
