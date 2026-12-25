// fix2570 (HB-1057 addendum 14): a lawful device roster
// inside a deviceRoster Promise carrying definitive failure
// fields drove fan-out although the host stated the roster
// read failed. The Promise is judged before adoption, so it
// degrades to the single-device send like an error-only
// answer. Fully offline.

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

const rosterRig = (answer) => {
	let slots = 0
	const rig = makeService({
		signal: { encryptForPeer: async () => { slots += 1; return { kind: 'msg', body: new Uint8Array([1]) } } },
		options: { deviceRoster: (jid) => (jid === PEER ? answer() : Promise.resolve(undefined)) }
	})
	return { rig, slots: () => slots }
}

test('fix2570 control: a lawful roster Promise with empty refusal fields fans out', async () => {
	for (const fields of LAWFUL) {
		const { rig, slots } = rosterRig(() => markedPromise([PEER, PEER_D1], fields))
		try {
			await peerSend(rig, 'DR2570-C')
			assert.equal(slots(), 2, JSON.stringify(fields))
			assert.equal(framesTo(rig.sent, PEER).length, 1)
		} finally {
			rig.service.dispose()
		}
	}
})

test('fix2570: a definitive roster Promise degrades to the single device', async () => {
	for (const fields of DEFINITIVE) {
		const { rig, slots } = rosterRig(() => markedPromise([PEER, PEER_D1], fields))
		try {
			await peerSend(rig, 'DR2570-T')
			assert.equal(slots(), 1, JSON.stringify(fields))
			assert.equal(framesTo(rig.sent, PEER).length, 1)
		} finally {
			rig.service.dispose()
		}
	}
})

test('fix2570 contrast: an error-only roster answer degrades the same way', async () => {
	const { rig, slots } = rosterRig(async () => ({ error: 'refused' }))
	try {
		await peerSend(rig, 'DR2570-X')
		assert.equal(slots(), 1)
		assert.equal(framesTo(rig.sent, PEER).length, 1)
	} finally {
		rig.service.dispose()
	}
})
