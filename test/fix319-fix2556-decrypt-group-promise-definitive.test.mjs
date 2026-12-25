// fix2556 (HB-609 addendum 171): lawful group plaintext
// inside a decryptFromGroup Promise carrying definitive
// failure fields committed although the provider stated the
// decrypt failed. The Promise is judged before adoption, so
// it takes the decrypt-failed verdict an error-only answer
// takes. Fully offline.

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

const groupStanza = (id) => ({
	tag: 'message',
	attrs: { from: GROUP, participant: PEER, id, type: 'text' },
	content: [{ tag: 'enc', attrs: { v: '2', type: 'skmsg' }, content: new Uint8Array([9, 9, 9]) }]
})

test('fix2556 control: a lawful group decrypt Promise with empty refusal fields commits', async () => {
	for (const fields of LAWFUL) {
		const rig = makeService({ signal: { decryptFromGroup: () => lawfulPromise(buildMessageProto({ text: 'grup halo' }), fields) } })
		try {
			await rig.inject(groupStanza('DG2556-C'))
			assert.equal(rig.ev.upserts.length, 1, JSON.stringify(fields))
			assert.equal(rig.ev.upserts[0].message.content.text, 'grup halo')
			assert.equal(rig.ev.decryptFail.length, 0)
		} finally {
			rig.service.dispose()
		}
	}
})

test('fix2556: a definitive group decrypt Promise is decrypt-failed, no commit', async () => {
	for (const fields of DEFINITIVE) {
		const rig = makeService({ signal: { decryptFromGroup: () => definitivePromise(buildMessageProto({ text: 'grup halo' }), fields) } })
		try {
			await rig.inject(groupStanza('DG2556-T'))
			assert.equal(rig.ev.upserts.length, 0, JSON.stringify(fields))
			assert.equal(rig.ev.decryptFail.length, 1)
			assert.equal(deliveryReceipts(rig.sent).length, 0)
		} finally {
			rig.service.dispose()
		}
	}
})

test('fix2556 contrast: an error-only group decrypt answer keeps the decrypt-failed verdict', async () => {
	const rig = makeService({ signal: { decryptFromGroup: async () => ({ error: 'refused' }) } })
	try {
		await rig.inject(groupStanza('DG2556-X'))
		assert.equal(rig.ev.upserts.length, 0)
		assert.equal(rig.ev.decryptFail.length, 1)
	} finally {
		rig.service.dispose()
	}
})
