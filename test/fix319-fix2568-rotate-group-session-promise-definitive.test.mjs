// fix2568 (HB-1044 addendum 27): a lawful rotation inside a
// rotateGroupSession Promise carrying definitive failure
// fields was adopted after a member departed although the
// provider stated the rotation failed. The Promise is judged
// before adoption, so it exhausts the retry budget like an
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

const rotated = () => ({ keyId: 2, distributionMessage: new Uint8Array([2]) })
const shrinkSend = async (rig) => {
	await groupSend(rig, 'RG2568-1', [MEMBER, MEMBER_B])
	return groupSend(rig, 'RG2568-2', [MEMBER])
}

test('fix2568 control: a lawful rotate Promise with empty refusal fields rotates once', async () => {
	for (const fields of LAWFUL) {
		let rotates = 0
		const rig = makeService({ signal: { rotateGroupSession: () => { rotates += 1; return markedPromise(rotated(), fields) } } })
		try {
			await shrinkSend(rig)
			assert.equal(rotates, 1, JSON.stringify(fields))
			assert.equal(framesTo(rig.sent, GROUP).length, 2)
			assert.equal(rig.service.deadLetters().length, 0)
		} finally {
			rig.service.dispose()
		}
	}
})

test('fix2568: a definitive rotate Promise exhausts the budget, no second group frame', async () => {
	for (const fields of DEFINITIVE) {
		let rotates = 0
		const rig = makeService({ signal: { rotateGroupSession: () => { rotates += 1; return markedPromise(rotated(), fields) } } })
		try {
			await assert.rejects(shrinkSend(rig), (err) => err.code === 'signal/encrypt-failed', JSON.stringify(fields))
			assert.equal(rotates, 5)
			assert.equal(framesTo(rig.sent, GROUP).length, 1)
			assert.equal(rig.service.deadLetters().length, 1)
		} finally {
			rig.service.dispose()
		}
	}
})

test('fix2568 contrast: an error-only rotate answer exhausts the same budget', async () => {
	let rotates = 0
	const rig = makeService({ signal: { rotateGroupSession: async () => { rotates += 1; return { error: 'refused' } } } })
	try {
		await assert.rejects(shrinkSend(rig), (err) => err.code === 'signal/encrypt-failed')
		assert.equal(rotates, 5)
		assert.equal(framesTo(rig.sent, GROUP).length, 1)
		assert.equal(rig.service.deadLetters().length, 1)
	} finally {
		rig.service.dispose()
	}
})
