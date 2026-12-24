// fix2258 (HB-878 addendum 43): a lawful allowedMediaHosts
// array carrying the definitive failure fields still
// admitted media from a custom host although the caller
// stated the host list failed. It now refuses
// messages/invalid-input at the snapshot, before the frame
// is built. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { SignalError } from '../dist/esm/kernel/errors.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'
import { computeMediaEncSha256 } from '../dist/esm/services/media.js'

const SELF = '628111@s.whatsapp.net'
const SELF_D1 = '628111:1@s.whatsapp.net'
const PEER = '628222@s.whatsapp.net'
const PEER_D1 = '628222:1@s.whatsapp.net'
const PEER2 = '628333@s.whatsapp.net'
const GROUP = '120363000001@g.us'
const settle = (ms = 120) => new Promise((resolve) => setTimeout(resolve, ms))
const withFields = (value, fields) => Object.assign(value, fields)
const beBytes = (value, length) => {
	const bytes = Buffer.alloc(length)
	bytes.writeUIntBE(value, 0, length)
	return new Uint8Array(bytes)
}

const makeRig = ({ signal: signalPatch = {}, port: portPatch = {}, options = {} } = {}) => {
	const state = { injections: 0, bundleProcessed: false, failEncrypt: false, resets: 0, encryptSlots: [], sessionReg: undefined }
	const signal = {
		encryptForPeer: async (peerId) => {
			state.encryptSlots.push(peerId)
			if (state.failEncrypt && !state.bundleProcessed) throw new SignalError('no-session', 'no session for slot')
			return { kind: 'msg', body: new Uint8Array([1]) }
		},
		encryptForGroup: async () => new Uint8Array([1]),
		createGroupSession: async () => ({ keyId: 1, distributionMessage: new Uint8Array([1]) }),
		rotateGroupSession: async () => ({ keyId: 2, distributionMessage: new Uint8Array([2]) }),
		processPeerBundle: async () => {
			state.injections += 1
			state.bundleProcessed = true
		},
		decryptFromPeer: async () => buildMessageProto({ text: 'hi' }),
		decryptFromGroup: async () => buildMessageProto({ text: 'hi' }),
		processGroupDistribution: async () => {},
		resetPeer: async () => { state.resets += 1 },
		ownPreKeyBundle: async () => ({}),
		identityKeyPair: async () => ({}),
		registrationId: async () => 4242,
		peerSessionInfo: async () => (state.sessionReg === undefined ? undefined : { registrationId: state.sessionReg }),
		loadMessageSecret: async () => undefined,
		loadGroupSenderKeyHolders: async () => undefined,
		saveGroupSenderKeyHolders: async () => {},
		...signalPatch
	}
	const sent = []
	const handlers = new Map()
	const bus = new TypedBus()
	const events = []
	for (const name of ['messages.upsert', 'messages.update', 'messages.meta-ai', 'messages.decrypt-failure', 'messages.retry-not-found', 'messages.send-rejected', 'messages.dead-letter']) {
		bus.on(name, (payload) => events.push({ name, payload }))
	}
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
		query: async () => ({ tag: 'iq', attrs: { type: 'result' }, content: [] }),
		...portPatch
	}
	const store = new MemoryMessageStore()
	const service = new MessagesService(port, bus, {
		sleep: async () => {},
		store,
		groupParticipants: async () => [PEER],
		...options
	})
	service.start()
	const inject = (node) => {
		for (const handler of [...(handlers.get(node.tag) ?? [])]) handler(node)
	}
	const frames = () => sent.filter((node) => node.tag === 'message')
	const receipts = () => sent.filter((node) => node.tag === 'receipt')
	const named = (name) => events.filter((event) => event.name === name)
	return { service, sent, state, events, inject, frames, receipts, named, store }
}

const KEY = new Uint8Array(32).fill(0x33)
const imageContent = () => ({
	image: {
		url: 'https://media.example.test/v/abc',
		mimetype: 'image/jpeg',
		fileSha256: new Uint8Array(32).fill(5),
		fileEncSha256: computeMediaEncSha256(KEY, 'image', new Uint8Array([1, 2, 3])),
		mediaKey: KEY,
		fileLength: 3,
		directPath: '/v/abc'
	}
})
const marked = (entries, fields) => Object.assign([...entries], fields)

test('fix2258 control: a lawful allowed host admits the media', async () => {
	const rig = makeRig()
	try {
		await rig.service.send(PEER, imageContent(), { messageId: 'MED2258-C', allowedMediaHosts: ['media.example.test'] })
		assert.equal(rig.frames().length, 1)
	} finally {
		rig.service.dispose()
	}
})

for (const [label, fields] of [
	['an error field', { error: 'host list read failed' }],
	['acknowledged false', { acknowledged: false }]
]) {
	test(`fix2258: allowedMediaHosts with ${label} refuses invalid-input`, async () => {
		const rig = makeRig()
		try {
			await assert.rejects(
				rig.service.send(PEER, imageContent(), { messageId: 'MED2258-T', allowedMediaHosts: marked(['media.example.test'], fields) }),
				(err) => err.code === 'messages/invalid-input'
			)
			assert.equal(rig.frames().length, 0)
		} finally {
			rig.service.dispose()
		}
	})
}

test('fix2258 contrast: no allowed host refuses invalid-locator', async () => {
	const rig = makeRig()
	try {
		await assert.rejects(
			rig.service.send(PEER, imageContent(), { messageId: 'MED2258-X' }),
			(err) => err.code === 'content/invalid-locator'
		)
		assert.equal(rig.frames().length, 0)
	} finally {
		rig.service.dispose()
	}
})
