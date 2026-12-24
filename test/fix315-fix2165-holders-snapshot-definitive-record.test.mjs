// fix2165 (HB-1044 addendum 23): a holders snapshot
// carrying the definitive failure fields beside a lawful
// key id and holder list was trusted as the distribution
// baseline although the provider stated the read failed, so
// a member recorded as holding the sender key never
// received its distribution frame. It now refuses
// invalid-holders-snapshot, like the error-only answer.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'

const SELF = '628111@s.whatsapp.net'
const PEER = '628222@s.whatsapp.net'
const GROUP = '120363000001@g.us'

const makeService = (holdersAnswer) => {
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
		loadGroupSenderKeyHolders: async () => holdersAnswer,
		saveGroupSenderKeyHolders: async () => {}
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
	const service = new MessagesService(port, new TypedBus(), {
		sleep: async () => {},
		store: new MemoryMessageStore(),
		groupParticipants: async () => [PEER]
	})
	service.start()
	return { service, sent }
}

const groupSend = (service) => service.send(GROUP, { text: 'grup' }, { groupMembers: [PEER], messageId: 'HLD2165' })
const messageFrames = (sent) => sent.filter((node) => node.tag === 'message')

test('fix2165 control: a lawful snapshot naming the holder sends without redistribution', async () => {
	const rig = makeService({ keyId: 1, holders: ['628222.0'] })
	try {
		await groupSend(rig.service)
		assert.equal(messageFrames(rig.sent).length, 1, 'the group frame only, no distribution copy')
	} finally {
		rig.service.dispose()
	}
})

for (const [label, answer] of [
	['a snapshot with an error field', { keyId: 1, holders: ['628222.0'], error: 'holders read failed' }],
	['a snapshot with acknowledged false', { keyId: 1, holders: ['628222.0'], acknowledged: false }],
	['an error-only snapshot (contrast)', { error: 'holders read failed' }]
]) {
	test(`fix2165: ${label} refuses invalid-holders-snapshot`, async () => {
		const rig = makeService(answer)
		try {
			await assert.rejects(groupSend(rig.service), (err) => err.code === 'messages/invalid-holders-snapshot')
			assert.equal(messageFrames(rig.sent).length, 0)
		} finally {
			rig.service.dispose()
		}
	})
}

test('fix2165 contrast: no snapshot at all distributes and sends', async () => {
	const rig = makeService(undefined)
	try {
		await groupSend(rig.service)
		assert.equal(messageFrames(rig.sent).length, 2, 'the distribution copy plus the group frame')
	} finally {
		rig.service.dispose()
	}
})
