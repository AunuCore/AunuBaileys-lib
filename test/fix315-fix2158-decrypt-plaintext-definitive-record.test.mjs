// fix2158 (HB-609 addendum 163): plaintext bytes carrying
// the definitive failure fields committed and drew a
// delivery receipt although the provider stated the decrypt
// failed. They now take the decrypt-failed verdict with its
// retry receipt, like a non-bytes answer. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'

const SELF = '628111@s.whatsapp.net'
const PEER = '628222@s.whatsapp.net'

const pub = (fill) => {
	const out = new Uint8Array(33)
	out[0] = 5
	out.fill(fill, 1)
	return out
}

const makeService = (decryptFromPeer) => {
	const signal = {
		encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([1]) }),
		encryptForGroup: async () => new Uint8Array([1]),
		createGroupSession: async () => ({ keyId: 1, distributionMessage: new Uint8Array([1]) }),
		rotateGroupSession: async () => ({ keyId: 2, distributionMessage: new Uint8Array([2]) }),
		processPeerBundle: async () => {},
		decryptFromPeer,
		decryptFromGroup: async () => buildMessageProto({ text: 'hi' }),
		processGroupDistribution: async () => {},
		resetPeer: async () => {},
		ownPreKeyBundle: async () => ({
			signedPreKey: { keyId: 1, keyPair: { publicKey: pub(7), privateKey: new Uint8Array(32).fill(8) }, signature: new Uint8Array(64).fill(9) },
			preKeys: [{ keyId: 2, keyPair: { publicKey: pub(10), privateKey: new Uint8Array(32).fill(11) } }]
		}),
		identityKeyPair: async () => ({ publicKey: pub(12), privateKey: new Uint8Array(32).fill(13) }),
		registrationId: async () => 4242,
		peerSessionInfo: async () => undefined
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
	const ev = { decryptFail: [], upserts: [] }
	bus.on('messages.decrypt-failure', (event) => ev.decryptFail.push(event))
	bus.on('messages.upsert', (event) => ev.upserts.push(event))
	const service = new MessagesService(port, bus, { sleep: async () => {}, store: new MemoryMessageStore() })
	service.start()
	const inject = async () => {
		const node = {
			tag: 'message',
			attrs: { from: PEER, id: 'DPT2158' },
			content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: new Uint8Array([9, 9, 9]) }]
		}
		await Promise.all([...(handlers.get('message') ?? [])].map((handler) => handler(node)))
		await new Promise((resolve) => setTimeout(resolve, 40))
	}
	return { service, sent, ev, inject }
}

const deliveryReceipts = (sent) => sent.filter((node) => node.tag === 'receipt' && node.attrs?.type === undefined)
const retryReceipts = (sent) => sent.filter((node) => node.tag === 'receipt' && node.attrs?.type === 'retry')

const markedBytes = (fields) => Object.assign(buildMessageProto({ text: 'hi' }), fields)

test('fix2158 control: plain plaintext bytes commit with a delivery receipt', async () => {
	const rig = makeService(async () => buildMessageProto({ text: 'hi' }))
	try {
		await rig.inject()
		assert.equal(rig.ev.upserts.length, 1)
		assert.equal(rig.ev.decryptFail.length, 0)
		assert.equal(deliveryReceipts(rig.sent).length, 1)
		assert.equal(retryReceipts(rig.sent).length, 0)
	} finally {
		rig.service.dispose()
	}
})

for (const [label, answer] of [
	['plaintext bytes with an error field', () => markedBytes({ error: 'decrypt failed' })],
	['plaintext bytes with acknowledged false', () => markedBytes({ acknowledged: false })],
	['error-only record (contrast)', () => ({ error: 'decrypt failed' })],
	['false answer (contrast)', () => false]
]) {
	test(`fix2158: ${label} is decrypt-failed with a retry receipt`, async () => {
		const rig = makeService(async () => answer())
		try {
			await rig.inject()
			assert.equal(rig.ev.upserts.length, 0)
			assert.equal(rig.ev.decryptFail.length, 1)
			assert.equal(rig.ev.decryptFail[0].code, 'signal/decrypt-failed')
			assert.equal(deliveryReceipts(rig.sent).length, 0)
			assert.equal(retryReceipts(rig.sent).length, 1)
		} finally {
			rig.service.dispose()
		}
	})
}
