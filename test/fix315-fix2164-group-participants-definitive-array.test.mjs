// fix2164 (HB-1082 addendum 8): a group participant array
// carrying the definitive failure fields expanded a status
// audience although the host stated the participant read
// failed, while the error-only record already refused. It
// now refuses group-participants-failed before the walk.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'

const SELF = '628111@s.whatsapp.net'
const PEER = '628222@s.whatsapp.net'
const GROUP = '120363123456789012@g.us'

const makeService = (groupParticipants) => {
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
	const service = new MessagesService(port, new TypedBus(), {
		sleep: async () => {},
		store: new MemoryMessageStore(),
		groupParticipants
	})
	service.start()
	return { service, sent }
}

const statusPost = (service) => service.send('status@broadcast', { text: 'status' }, { statusMentions: [GROUP] })

test('fix2164 control: a lawful participant list posts the status', async () => {
	const rig = makeService(async () => [PEER])
	try {
		await statusPost(rig.service)
		await new Promise((resolve) => setTimeout(resolve, 40))
		assert.equal(rig.sent.filter((node) => node.tag === 'message' && node.attrs?.to === 'status@broadcast').length, 1)
		assert.equal(rig.service.deadLetters().length, 0)
	} finally {
		rig.service.dispose()
	}
})

for (const [label, answer] of [
	['a participant array with an error field', () => Object.assign([PEER], { error: 'participants read failed' })],
	['a participant array with acknowledged false', () => Object.assign([PEER], { acknowledged: false })],
	['an error-only record (contrast)', () => ({ error: 'participants read failed' })]
]) {
	test(`fix2164: ${label} refuses group-participants-failed`, async () => {
		const rig = makeService(async () => answer())
		try {
			await assert.rejects(statusPost(rig.service), (err) => err.code === 'messages/group-participants-failed')
			assert.equal(rig.sent.filter((node) => node.tag === 'message').length, 0)
			assert.equal(rig.service.deadLetters().length, 0)
		} finally {
			rig.service.dispose()
		}
	})
}

test('fix2164 contrast: an undefined participant answer is the empty audience verdict', async () => {
	const rig = makeService(async () => undefined)
	try {
		await assert.rejects(statusPost(rig.service), (err) => err.code === 'messages/status-audience-empty')
	} finally {
		rig.service.dispose()
	}
})
