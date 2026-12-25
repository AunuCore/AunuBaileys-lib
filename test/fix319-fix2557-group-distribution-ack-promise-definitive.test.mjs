// fix2557 (HB-736 addendum 6): a void ack inside a
// processGroupDistribution Promise carrying definitive
// failure fields read as an installed sender-key chain
// although the provider stated the install failed. The
// Promise is judged before adoption, so it takes the
// distribution-failed verdict an error-only ack takes.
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

const distributionService = (processGroupDistribution) => {
	let calls = 0
	const rig = makeService({
		signal: {
			decryptFromPeer: async () =>
				buildMessageProto({ senderKeyDistribution: { groupId: GROUP, distribution: new Uint8Array([9, 9, 9]) } }),
			processGroupDistribution: (...args) => {
				calls += 1
				return processGroupDistribution(...args)
			}
		}
	})
	return { rig, calls: () => calls }
}

test('fix2557 control: a lawful distribution ack Promise with empty refusal fields installs', async () => {
	for (const fields of LAWFUL) {
		const { rig, calls } = distributionService(() => lawfulPromise(undefined, fields))
		try {
			await rig.inject(rig.peerStanza('SKDM2557-C'))
			assert.equal(calls(), 1, JSON.stringify(fields))
			assert.equal(rig.ev.upserts.length, 1)
			assert.equal(deliveryReceipts(rig.sent).length, 1)
			assert.equal(rig.ev.decryptFail.length, 0)
		} finally {
			rig.service.dispose()
		}
	}
})

test('fix2557: a definitive distribution ack Promise declines, no commit or receipt', async () => {
	for (const fields of DEFINITIVE) {
		const { rig, calls } = distributionService(() => definitivePromise(undefined, fields))
		try {
			await rig.inject(rig.peerStanza('SKDM2557-T'))
			assert.equal(calls(), 1, JSON.stringify(fields))
			assert.equal(rig.ev.upserts.length, 0)
			assert.equal(deliveryReceipts(rig.sent).length, 0)
			assert.equal(rig.ev.decryptFail.length, 1)
			assert.equal(rig.ev.decryptFail[0].code, 'messages/distribution-failed')
		} finally {
			rig.service.dispose()
		}
	}
})

test('fix2557 contrast: an error-only distribution ack keeps the distribution-failed verdict', async () => {
	const { rig } = distributionService(async () => ({ error: 'refused' }))
	try {
		await rig.inject(rig.peerStanza('SKDM2557-X'))
		assert.equal(rig.ev.upserts.length, 0)
		assert.equal(deliveryReceipts(rig.sent).length, 0)
		assert.equal(rig.ev.decryptFail.length, 1)
	} finally {
		rig.service.dispose()
	}
})
