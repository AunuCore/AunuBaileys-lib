// fix2559 (HB-1015 addendum 166): a durable record inside
// a store.getInbound Promise carrying definitive failure
// fields was trusted as an old commit, so decryption was
// skipped although the store stated the read failed. The
// Promise is judged before adoption, so the stanza takes
// the ordinary decrypt path an error-only answer takes.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'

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

const durableRecord = (id) => ({
	id,
	chatId: PEER,
	from: PEER,
	fromMe: false,
	content: { text: 'halo' },
	timestamp: 1700000000
})
const inboundService = (answer) => {
	let decrypts = 0
	let upserts = 0
	const inner = new MemoryMessageStore()
	const store = {
		upsert: (chatId, message) => {
			upserts += 1
			return inner.upsert(chatId, message)
		},
		get: async () => undefined,
		getInbound: (chatId, id) => answer(chatId, id)
	}
	const rig = makeService({
		store,
		signal: {
			decryptFromPeer: async () => {
				decrypts += 1
				return buildMessageProto({ text: 'halo' })
			}
		}
	})
	return { rig, decrypts: () => decrypts, upserts: () => upserts }
}

test('fix2559 control: a lawful getInbound Promise with empty refusal fields is the durable commit', async () => {
	for (const fields of LAWFUL) {
		const { rig, decrypts } = inboundService((_chatId, id) => lawfulPromise(durableRecord(id), fields))
		try {
			await rig.inject(rig.peerStanza('GI2559-C'))
			assert.equal(decrypts(), 0, JSON.stringify(fields))
			assert.equal(deliveryReceipts(rig.sent).length, 1)
		} finally {
			rig.service.dispose()
		}
	}
})

test('fix2559: a definitive getInbound Promise is no durable record, decryption runs', async () => {
	for (const fields of DEFINITIVE) {
		const { rig, decrypts, upserts } = inboundService((_chatId, id) => definitivePromise(durableRecord(id), fields))
		try {
			await rig.inject(rig.peerStanza('GI2559-T'))
			assert.equal(decrypts(), 1, JSON.stringify(fields))
			assert.equal(upserts(), 1)
			assert.equal(rig.ev.upserts.length, 1)
			assert.equal(deliveryReceipts(rig.sent).length, 1)
		} finally {
			rig.service.dispose()
		}
	}
})

test('fix2559 contrast: an error-only getInbound answer keeps the decrypt path', async () => {
	const { rig, decrypts, upserts } = inboundService(async () => ({ error: 'refused' }))
	try {
		await rig.inject(rig.peerStanza('GI2559-X'))
		assert.equal(decrypts(), 1)
		assert.equal(upserts(), 1)
	} finally {
		rig.service.dispose()
	}
})
