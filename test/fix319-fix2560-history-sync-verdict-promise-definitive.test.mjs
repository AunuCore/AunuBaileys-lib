// fix2560 (HB-729 addendum 66): a true verdict inside a
// historySyncProcessor.handleNotification Promise carrying
// definitive failure fields committed the handled marker
// and drew receipts although the processor stated it
// failed. The Promise is judged before adoption, so it
// takes the refused verdict an error-only answer takes.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'
import { ACK_DECLINED } from '../dist/esm/client/index.js'
import { ProtoWriter } from '../dist/esm/kernel/session/index.js'

const SELF = '628111@s.whatsapp.net'
const PEER = '628222@s.whatsapp.net'
const GROUP = '120363091111111111@g.us'

const pub = (fill) => {
	const out = new Uint8Array(33)
	out[0] = 5
	out.fill(fill, 1)
	return out
}
const validBundle = () => ({
	signedPreKey: { keyId: 1, keyPair: { publicKey: pub(7), privateKey: new Uint8Array(32).fill(8) }, signature: new Uint8Array(64).fill(9) },
	preKeys: [{ keyId: 2, keyPair: { publicKey: pub(10), privateKey: new Uint8Array(32).fill(11) } }]
})
const validIdentity = () => ({ publicKey: pub(12), privateKey: new Uint8Array(32).fill(13) })

const DEFINITIVE = [{ error: 'refused' }, { acknowledged: false }, { errors: ['refused'] }]
const LAWFUL = [{ error: 0 }, { error: '' }, { errors: [] }, { acknowledged: true }]
const definitivePromise = (value, fields) => Object.assign(Promise.resolve(value), fields)
const lawfulPromise = (value, fields) => Object.assign(Promise.resolve(value), fields)

const makeService = (overrides = {}) => {
	const signal = {
		encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([1]) }),
		encryptForGroup: async () => new Uint8Array([1]),
		createGroupSession: async () => ({ keyId: 1, distributionMessage: new Uint8Array([1]) }),
		rotateGroupSession: async () => ({ keyId: 2, distributionMessage: new Uint8Array([2]) }),
		processPeerBundle: async () => {},
		decryptFromPeer: async () => buildMessageProto({ text: 'halo' }),
		decryptFromGroup: async () => buildMessageProto({ text: 'grup halo' }),
		processGroupDistribution: async () => {},
		resetPeer: async () => {},
		ownPreKeyBundle: async () => validBundle(),
		identityKeyPair: async () => validIdentity(),
		registrationId: async () => 4242,
		peerSessionInfo: async () => undefined,
		...overrides.signal
	}
	const sent = []
	const handlers = new Map()
	const port = {
		signal,
		identity: new IdentityMap(),
		sendNode: (node) => { sent.push(node) },
		sendNodeTracked: async (node) => { sent.push(node) },
		creds: () => ({ me: { id: SELF } }),
		onNode: (tag, handler) => {
			if (!handlers.has(tag)) handlers.set(tag, new Set())
			handlers.get(tag).add(handler)
			return () => handlers.get(tag).delete(handler)
		},
		query: async () => ({ tag: 'iq', attrs: { type: 'result' }, content: [] })
	}
	const bus = new TypedBus()
	const ev = { decryptFail: [], upserts: [], commitFailed: [], resetFailed: [] }
	bus.on('messages.decrypt-failure', (event) => ev.decryptFail.push(event))
	bus.on('messages.upsert', (event) => ev.upserts.push(event))
	bus.on('messages.commit-failed', (event) => ev.commitFailed.push(event))
	bus.on('messages.session-reset-failed', (event) => ev.resetFailed.push(event))
	const service = new MessagesService(port, bus, {
		sleep: async () => {},
		store: overrides.store ?? new MemoryMessageStore(),
		...(overrides.historySyncProcessor ? { historySyncProcessor: overrides.historySyncProcessor } : {})
	})
	service.start()
	const inject = async (node) => {
		let result
		for (const handler of [...(handlers.get(node.tag) ?? [])]) result = await handler(node)
		await new Promise((resolve) => setTimeout(resolve, 40))
		return result
	}
	const peerStanza = (id) => ({
		tag: 'message',
		attrs: { from: PEER, id, type: 'text' },
		content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: new Uint8Array([9, 9, 9]) }]
	})
	return { service, sent, ev, inject, peerStanza }
}

const deliveryReceipts = (sent) => sent.filter((node) => node.tag === 'receipt' && node.attrs?.type === undefined)
const retryReceipts = (sent) => sent.filter((node) => node.tag === 'receipt' && node.attrs?.type === 'retry')

const historyProtoBytes = () => {
	const notification = new ProtoWriter().varintField(6, 1).varintField(7, 1).finish()
	const protocol = new ProtoWriter().varintField(2, 5).bytesField(6, notification).finish()
	return new ProtoWriter().bytesField(12, protocol).finish()
}
const historyService = (answer) => {
	const inner = new MemoryMessageStore()
	const rig = makeService({
		store: inner,
		signal: { decryptFromPeer: async () => historyProtoBytes() },
		historySyncProcessor: { handleNotification: () => answer() }
	})
	return { rig, inner }
}
const histSyncReceipts = (sent) => sent.filter((node) => node.tag === 'receipt' && node.attrs?.type === 'hist_sync')

test('fix2560 control: a lawful history verdict Promise with empty refusal fields is handled', async () => {
	for (const fields of LAWFUL) {
		const { rig, inner } = historyService(() => lawfulPromise(true, fields))
		try {
			await rig.inject(rig.peerStanza('HIST2560-C'))
			assert.equal(inner.get(PEER, 'HIST2560-C')?.historySync, true, JSON.stringify(fields))
			assert.equal(deliveryReceipts(rig.sent).length, 1)
			assert.equal(histSyncReceipts(rig.sent).length, 1)
		} finally {
			rig.service.dispose()
		}
	}
})

test('fix2560: a definitive history verdict Promise is refused, no marker or receipt', async () => {
	for (const fields of DEFINITIVE) {
		const { rig, inner } = historyService(() => definitivePromise(true, fields))
		try {
			const result = await rig.inject(rig.peerStanza('HIST2560-T'))
			assert.equal(result, ACK_DECLINED, JSON.stringify(fields))
			assert.equal(inner.get(PEER, 'HIST2560-T')?.historySync, undefined)
			assert.equal(deliveryReceipts(rig.sent).length, 0)
			assert.equal(histSyncReceipts(rig.sent).length, 0)
		} finally {
			rig.service.dispose()
		}
	}
})

test('fix2560 contrast: an error-only history answer keeps the refused verdict', async () => {
	const { rig, inner } = historyService(async () => ({ error: 'refused' }))
	try {
		const result = await rig.inject(rig.peerStanza('HIST2560-X'))
		assert.equal(result, ACK_DECLINED)
		assert.equal(inner.get(PEER, 'HIST2560-X')?.historySync, undefined)
		assert.equal(deliveryReceipts(rig.sent).length, 0)
		assert.equal(histSyncReceipts(rig.sent).length, 0)
	} finally {
		rig.service.dispose()
	}
})
