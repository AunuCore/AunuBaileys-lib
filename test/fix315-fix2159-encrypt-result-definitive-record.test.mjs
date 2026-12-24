// fix2159 (HB-1004 addendum 392): encrypt and group-session
// results carrying the definitive failure fields beside
// lawful material passed their validators and framed as
// lawful sends although the provider stated the operation
// failed. All three validators now refuse encrypt-failed,
// like the error-only answer. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'

const SELF = '628111@s.whatsapp.net'
const PEER = '628222@s.whatsapp.net'
const GROUP = '120363000001@g.us'

const makeService = (signalOverrides = {}) => {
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
		...signalOverrides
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
	const service = new MessagesService(port, new TypedBus(), { sleep: async () => {}, store: new MemoryMessageStore() })
	service.start()
	return { service, sent }
}

const frames = (sent) => sent.filter((node) => node.tag === 'message')

test('fix2159 control: lawful encrypt results frame on all three arms', async () => {
	const peer = makeService()
	try {
		await peer.service.send(PEER, { text: 'halo' }, { messageId: 'ENC2159-C1' })
		assert.equal(frames(peer.sent).length, 1)
	} finally {
		peer.service.dispose()
	}

	const group = makeService()
	try {
		await group.service.send(GROUP, { text: 'grup' }, { groupMembers: [PEER], messageId: 'ENC2159-C2' })
		assert.ok(frames(group.sent).length >= 1)
	} finally {
		group.service.dispose()
	}
})

for (const [label, fields] of [
	['an error field', { error: 'encrypt failed' }],
	['acknowledged false', { acknowledged: false }]
]) {
	test(`fix2159: a peer ciphertext with ${label} refuses encrypt-failed, no frame`, async () => {
		const rig = makeService({
			encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([1]), ...fields })
		})
		try {
			await assert.rejects(
				rig.service.send(PEER, { text: 'halo' }, { messageId: 'ENC2159-P' }),
				(err) => err.code === 'signal/encrypt-failed'
			)
			assert.equal(frames(rig.sent).length, 0)
		} finally {
			rig.service.dispose()
		}
	})

	test(`fix2159: group ciphertext bytes with ${label} refuse encrypt-failed`, async () => {
		const rig = makeService({
			encryptForGroup: async () => Object.assign(new Uint8Array([1]), fields)
		})
		try {
			await assert.rejects(
				rig.service.send(GROUP, { text: 'grup' }, { groupMembers: [PEER], messageId: 'ENC2159-G' }),
				(err) => err.code === 'signal/encrypt-failed'
			)
		} finally {
			rig.service.dispose()
		}
	})

	test(`fix2159: a group session with ${label} refuses encrypt-failed`, async () => {
		const rig = makeService({
			createGroupSession: async () => ({ keyId: 1, distributionMessage: new Uint8Array([1]), ...fields })
		})
		try {
			await assert.rejects(
				rig.service.send(GROUP, { text: 'grup' }, { groupMembers: [PEER], messageId: 'ENC2159-S' }),
				(err) => err.code === 'signal/encrypt-failed'
			)
		} finally {
			rig.service.dispose()
		}
	})
}

test('fix2159 contrast: an error-only encrypt answer refuses the same way', async () => {
	const rig = makeService({
		encryptForPeer: async () => ({ error: 'encrypt failed' })
	})
	try {
		await assert.rejects(
			rig.service.send(PEER, { text: 'halo' }, { messageId: 'ENC2159-X' }),
			(err) => err.code === 'signal/encrypt-failed'
		)
		assert.equal(frames(rig.sent).length, 0)
	} finally {
		rig.service.dispose()
	}
})
