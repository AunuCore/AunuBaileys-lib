// fix2567 (HB-736 addendum 7): a lawful group session inside
// a createGroupSession Promise carrying definitive failure
// fields distributed and framed although the provider stated
// creation failed. The Promise is judged before adoption, so
// it takes the verdict an error-only answer takes.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'

const SELF = '628111@s.whatsapp.net'
const PEER = '628222@s.whatsapp.net'
const PEER_D1 = '628222:1@s.whatsapp.net'
const MEMBER = '628222@s.whatsapp.net'
const MEMBER_B = '628333@s.whatsapp.net'
const GROUP = '120363001@g.us'

const DEFINITIVE = [{ error: 'refused' }, { acknowledged: false }, { errors: ['refused'] }]
const LAWFUL = [{ error: 0 }, { error: '' }, { errors: [] }, { acknowledged: true }]
const markedPromise = (value, fields) => Object.assign(Promise.resolve(value), fields)

const makeService = (overrides = {}) => {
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
		loadGroupSenderKeyHolders: async () => undefined,
		saveGroupSenderKeyHolders: async () => {},
		...overrides.signal
	}
	const sent = []
	const port = {
		signal,
		identity: new IdentityMap(),
		sendNode: (node) => { sent.push(node) },
		creds: () => ({ me: { id: SELF } }),
		onNode: () => () => {},
		query: async () => ({ tag: 'iq', attrs: { type: 'result' }, content: [] }),
		...overrides.port
	}
	const service = new MessagesService(port, new TypedBus(), {
		sleep: async () => {},
		store: new MemoryMessageStore(),
		...overrides.options
	})
	service.start()
	return { service, sent }
}

const messageFrames = (sent) => sent.filter((node) => node.tag === 'message')
const framesTo = (sent, to) => messageFrames(sent).filter((node) => node.attrs?.to === to)
const peerSend = (rig, id) => rig.service.send(PEER, { text: 'halo' }, { messageId: id })
const groupSend = (rig, id, members = [MEMBER]) => rig.service.send(GROUP, { text: 'hello' }, { messageId: id, groupMembers: members })

const session = () => ({ keyId: 1, distributionMessage: new Uint8Array([1]) })

test('fix2567 control: a lawful create Promise with empty refusal fields distributes', async () => {
	for (const fields of LAWFUL) {
		const rig = makeService({ signal: { createGroupSession: () => markedPromise(session(), fields) } })
		try {
			await groupSend(rig, 'CG2567-C')
			assert.equal(framesTo(rig.sent, MEMBER).length, 1, JSON.stringify(fields))
			assert.equal(framesTo(rig.sent, GROUP).length, 1)
			assert.equal(rig.service.deadLetters().length, 0)
		} finally {
			rig.service.dispose()
		}
	}
})

test('fix2567: a definitive create Promise distributes nothing and frames nothing', async () => {
	for (const fields of DEFINITIVE) {
		const rig = makeService({ signal: { createGroupSession: () => markedPromise(session(), fields) } })
		try {
			await assert.rejects(groupSend(rig, 'CG2567-T'), (err) => err.code === 'signal/encrypt-failed', JSON.stringify(fields))
			assert.equal(messageFrames(rig.sent).length, 0)
			assert.equal(rig.service.deadLetters().length, 1)
		} finally {
			rig.service.dispose()
		}
	}
})

test('fix2567 contrast: an error-only create answer keeps the same verdict', async () => {
	const rig = makeService({ signal: { createGroupSession: async () => ({ error: 'refused' }) } })
	try {
		await assert.rejects(groupSend(rig, 'CG2567-X'), (err) => err.code === 'signal/encrypt-failed')
		assert.equal(messageFrames(rig.sent).length, 0)
		assert.equal(rig.service.deadLetters().length, 1)
	} finally {
		rig.service.dispose()
	}
})
