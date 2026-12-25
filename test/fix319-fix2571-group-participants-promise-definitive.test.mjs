// fix2571 (HB-1082 addendum 12): a lawful participant list
// inside a groupParticipants Promise carrying definitive
// failure fields expanded a status audience although the
// host stated the read failed. The Promise is judged before
// adoption, so it refuses group-participants-failed like an
// error-only answer. Fully offline.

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

const statusSend = (rig) => rig.service.send('status@broadcast', { text: 'status' }, { statusMentions: [GROUP] })

test('fix2571 control: a lawful participants Promise with empty refusal fields posts', async () => {
	for (const fields of LAWFUL) {
		const rig = makeService({ options: { groupParticipants: () => markedPromise([PEER], fields) } })
		try {
			await statusSend(rig)
			assert.equal(messageFrames(rig.sent).length, 3, JSON.stringify(fields))
			assert.equal(framesTo(rig.sent, 'status@broadcast').length, 1)
			assert.equal(rig.service.deadLetters().length, 0)
		} finally {
			rig.service.dispose()
		}
	}
})

test('fix2571: a definitive participants Promise refuses group-participants-failed', async () => {
	for (const fields of DEFINITIVE) {
		const rig = makeService({ options: { groupParticipants: () => markedPromise([PEER], fields) } })
		try {
			await assert.rejects(statusSend(rig), (err) => err.code === 'messages/group-participants-failed', JSON.stringify(fields))
			assert.equal(messageFrames(rig.sent).length, 0)
			assert.equal(rig.service.deadLetters().length, 0)
		} finally {
			rig.service.dispose()
		}
	}
})

test('fix2571 contrast: an error-only participants answer refuses the same way', async () => {
	const rig = makeService({ options: { groupParticipants: async () => ({ error: 'refused' }) } })
	try {
		await assert.rejects(statusSend(rig), (err) => err.code === 'messages/group-participants-failed')
		assert.equal(messageFrames(rig.sent).length, 0)
	} finally {
		rig.service.dispose()
	}
})
