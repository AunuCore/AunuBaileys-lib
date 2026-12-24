// fix2157 (HB-1011 addendum 2): a peerSessionInfo answer
// carrying the definitive failure fields beside a lawful
// registration id and base key read as session evidence, so
// the pre-key fallback gate opened and decryption ran over
// a session whose provider stated the read failed. It is no
// evidence now, like the error-only answer. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { SignalError } from '../dist/esm/kernel/errors.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'

const SELF = '628111@s.whatsapp.net'
const PEER = '628222@s.whatsapp.net'
const PEER_LID = '777001@lid'

const makeService = (peerSessionInfo) => {
	const slots = []
	const signal = {
		encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([1]) }),
		encryptForGroup: async () => new Uint8Array([1]),
		createGroupSession: async () => ({ keyId: 1, distributionMessage: new Uint8Array([1]) }),
		rotateGroupSession: async () => ({ keyId: 2, distributionMessage: new Uint8Array([2]) }),
		processPeerBundle: async () => {},
		decryptFromPeer: async (peerId) => {
			slots.push(peerId)
			if (peerId.includes('628222')) {
				throw new SignalError('no-session', 'no session under the canonical slot')
			}
			return buildMessageProto({ text: 'hi' })
		},
		decryptFromGroup: async () => buildMessageProto({ text: 'hi' }),
		processGroupDistribution: async () => {},
		resetPeer: async () => {},
		ownPreKeyBundle: async () => ({}),
		identityKeyPair: async () => ({}),
		registrationId: async () => 4242,
		peerSessionInfo
	}
	const sent = []
	const handlers = new Map()
	const identity = new IdentityMap()
	identity.link(PEER, PEER_LID)
	const port = {
		signal,
		identity,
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
			attrs: { from: PEER_LID, id: 'PSI2157' },
			content: [{ tag: 'enc', attrs: { v: '2', type: 'pkmsg' }, content: new Uint8Array([9, 9, 9]) }]
		}
		await Promise.all([...(handlers.get('message') ?? [])].map((handler) => handler(node)))
	}
	return { service, slots, ev, inject }
}

const validInfo = { registrationId: 111, baseKey: 'base-key' }

test('fix2157 control: lawful session info opens the fallback slot', async () => {
	const rig = makeService(async () => validInfo)
	try {
		await rig.inject()
		assert.equal(rig.ev.upserts.length, 1)
		assert.equal(rig.ev.decryptFail.length, 0)
		assert.equal(rig.slots.length, 2, 'canonical slot, then the gated fallback slot')
	} finally {
		rig.service.dispose()
	}
})

for (const [label, info] of [
	['valid info with an error field', { ...validInfo, error: 'session read failed' }],
	['valid info with acknowledged false', { ...validInfo, acknowledged: false }],
	['error-only answer (contrast)', { error: 'session read failed' }],
	['undefined answer (contrast)', undefined]
]) {
	test(`fix2157: ${label} is no evidence, the fallback stays shut`, async () => {
		const rig = makeService(async () => info)
		try {
			await rig.inject()
			assert.equal(rig.ev.upserts.length, 0)
			assert.equal(rig.ev.decryptFail.length, 1)
			assert.equal(rig.slots.length, 1, 'only the canonical slot was attempted')
		} finally {
			rig.service.dispose()
		}
	})
}
