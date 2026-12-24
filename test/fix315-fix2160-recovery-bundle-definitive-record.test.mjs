// fix2160 (HB-614 addendum 30): a recovery bundle or
// identity carrying the definitive failure fields beside
// lawful key material still built retry-receipt content
// with keys although the provider stated the read failed.
// It now answers session-reset-failed with no receipt, like
// the error-only bundle. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { SignalError } from '../dist/esm/kernel/errors.js'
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
const validBundle = () => ({
	signedPreKey: { keyId: 1, keyPair: { publicKey: pub(7), privateKey: new Uint8Array(32).fill(8) }, signature: new Uint8Array(64).fill(9) },
	preKeys: [{ keyId: 2, keyPair: { publicKey: pub(10), privateKey: new Uint8Array(32).fill(11) } }]
})
const validIdentity = () => ({ publicKey: pub(12), privateKey: new Uint8Array(32).fill(13) })

const makeService = ({ bundle, identity }) => {
	const signal = {
		encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([1]) }),
		encryptForGroup: async () => new Uint8Array([1]),
		createGroupSession: async () => ({ keyId: 1, distributionMessage: new Uint8Array([1]) }),
		rotateGroupSession: async () => ({ keyId: 2, distributionMessage: new Uint8Array([2]) }),
		processPeerBundle: async () => {},
		decryptFromPeer: async () => {
			throw new SignalError('invalid-ciphertext', 'decryptFromPeer: ratchet message fails its MAC on a known receiving chain')
		},
		decryptFromGroup: async () => buildMessageProto({ text: 'hi' }),
		processGroupDistribution: async () => {},
		resetPeer: async () => {},
		ownPreKeyBundle: async () => bundle,
		identityKeyPair: async () => identity,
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
	const ev = { decryptFail: [], resetFailed: [] }
	bus.on('messages.decrypt-failure', (event) => ev.decryptFail.push(event))
	bus.on('messages.session-reset-failed', (event) => ev.resetFailed.push(event))
	const service = new MessagesService(port, bus, { sleep: async () => {}, store: new MemoryMessageStore() })
	service.start()
	const inject = async (id) => {
		const node = {
			tag: 'message',
			attrs: { from: PEER, id, type: 'text' },
			content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: new Uint8Array([1, 2, 3]) }]
		}
		await Promise.all([...(handlers.get('message') ?? [])].map((handler) => handler(node)))
		await new Promise((resolve) => setTimeout(resolve, 40))
	}
	return { service, sent, ev, inject }
}

const retryReceipts = (sent) => sent.filter((node) => node.tag === 'receipt' && node.attrs?.type === 'retry')
const receiptsWithKeys = (sent) =>
	retryReceipts(sent).filter((node) => Array.isArray(node.content) && node.content.some((child) => child.tag === 'keys'))

test('fix2160 control: a lawful bundle builds a retry receipt with keys', async () => {
	const rig = makeService({ bundle: validBundle(), identity: validIdentity() })
	try {
		await rig.inject('REC2160-C')
		assert.equal(rig.ev.resetFailed.length, 0)
		assert.equal(retryReceipts(rig.sent).length, 1)
		assert.equal(receiptsWithKeys(rig.sent).length, 1)
	} finally {
		rig.service.dispose()
	}
})

for (const [label, material] of [
	['a bundle with an error field', { bundle: { ...validBundle(), error: 'bundle read failed' }, identity: validIdentity() }],
	['a bundle with acknowledged false', { bundle: { ...validBundle(), acknowledged: false }, identity: validIdentity() }],
	['an identity with an error field', { bundle: validBundle(), identity: { ...validIdentity(), error: 'identity read failed' } }],
	['an identity with acknowledged false', { bundle: validBundle(), identity: { ...validIdentity(), acknowledged: false } }],
	['an error-only bundle (contrast)', { bundle: { error: 'bundle read failed' }, identity: validIdentity() }]
]) {
	test(`fix2160: ${label} answers session-reset-failed, no receipt`, async () => {
		const rig = makeService(material)
		try {
			await rig.inject('REC2160-T')
			assert.equal(rig.ev.resetFailed.length, 1)
			assert.equal(retryReceipts(rig.sent).length, 0)
			assert.equal(receiptsWithKeys(rig.sent).length, 0)
		} finally {
			rig.service.dispose()
		}
	})
}
