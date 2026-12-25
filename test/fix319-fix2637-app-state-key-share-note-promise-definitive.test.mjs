// fix2637 (HB-676 addendum 296): a void noteAppStateSyncKeyShare
// ack inside a Promise carrying definitive failure fields read
// as keys landed, so the marker committed and the stanza was
// receipted although the port stated the share failed. The
// Promise is judged before adoption, so it takes the
// commit-failed + ACK_DECLINED verdict an error-only ack
// takes. Fully offline.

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

const DEFINITIVE = [{ error: 'refused' }, { acknowledged: false }, { errors: ['refused'] }]
const LAWFUL = [{ error: 0 }, { error: '' }, { errors: [] }, { acknowledged: true }]
const markedPromise = (value, fields) => Object.assign(Promise.resolve(value), fields)

const keyShareProtoBytes = () => {
	const keyIdMessage = new ProtoWriter().bytesField(1, Buffer.from('appstate-key-1', 'utf8')).finish()
	const keyDataMessage = new ProtoWriter().bytesField(1, Buffer.alloc(32, 0x2a)).varintField(3, 1765000000).finish()
	const key = new ProtoWriter().bytesField(1, keyIdMessage).bytesField(2, keyDataMessage).finish()
	const share = new ProtoWriter().bytesField(1, key).finish()
	const protocol = new ProtoWriter().varintField(2, 7).bytesField(7, share).finish()
	return new ProtoWriter().bytesField(12, protocol).finish()
}

const makeService = (noteAnswer) => {
	const state = { notes: 0 }
	const signal = {
		encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([1]) }),
		encryptForGroup: async () => new Uint8Array([1]),
		createGroupSession: async () => ({ keyId: 1, distributionMessage: new Uint8Array([1]) }),
		rotateGroupSession: async () => ({ keyId: 2, distributionMessage: new Uint8Array([2]) }),
		processPeerBundle: async () => {},
		decryptFromPeer: async () => keyShareProtoBytes(),
		decryptFromGroup: async () => buildMessageProto({ text: 'hi' }),
		processGroupDistribution: async () => {},
		resetPeer: async () => {},
		ownPreKeyBundle: async () => ({}),
		identityKeyPair: async () => ({}),
		registrationId: async () => 4242,
		peerSessionInfo: async () => undefined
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
		noteAppStateSyncKeyShare: () => {
			state.notes += 1
			return noteAnswer()
		}
	}
	const bus = new TypedBus()
	const ev = { commitFail: [] }
	bus.on('messages.commit-failed', (event) => ev.commitFail.push(event))
	const service = new MessagesService(port, bus, { sleep: async () => {}, store: new MemoryMessageStore() })
	service.start()
	const inject = (node) => [...(handlers.get(node.tag) ?? [])].map((handler) => handler(node))
	return { service, sent, ev, state, inject }
}

const encNode = (id) => ({
	tag: 'message',
	attrs: { from: PEER, id },
	content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: new Uint8Array([9, 9, 9]) }]
})
const deliveryReceipts = (sent) => sent.filter((node) => node.tag === 'receipt' && node.attrs?.type === undefined)

const run = async (noteAnswer) => {
	const rig = makeService(noteAnswer)
	try {
		const [settled] = rig.inject(encNode('K2637'))
		const verdict = await settled
		return { rig, verdict }
	} finally {
		rig.service.dispose()
	}
}

test('fix2637 control: a lawful key-share ack Promise with empty refusal fields commits and acks', async () => {
	for (const fields of LAWFUL) {
		const { rig, verdict } = await run(() => markedPromise(undefined, fields))
		assert.equal(verdict, undefined, JSON.stringify(fields))
		assert.equal(rig.state.notes, 1)
		assert.equal(rig.ev.commitFail.length, 0)
		assert.equal(deliveryReceipts(rig.sent).length, 1)
	}
})

test('fix2637: a definitive key-share ack Promise declines the ack, no commit or receipt', async () => {
	for (const fields of DEFINITIVE) {
		const { rig, verdict } = await run(() => markedPromise(undefined, fields))
		assert.equal(verdict, ACK_DECLINED, JSON.stringify(fields))
		assert.equal(rig.state.notes, 1)
		assert.equal(rig.ev.commitFail.length, 1)
		assert.equal(rig.ev.commitFail[0].code, 'messages/commit-failed')
		assert.equal(deliveryReceipts(rig.sent).length, 0)
	}
})

test('fix2637 contrast: an error-only key-share ack keeps the declined verdict', async () => {
	const { rig, verdict } = await run(async () => ({ error: 'refused' }))
	assert.equal(verdict, ACK_DECLINED)
	assert.equal(rig.state.notes, 1)
	assert.equal(rig.ev.commitFail.length, 1)
	assert.equal(deliveryReceipts(rig.sent).length, 0)
})
