// fix2163 (HB-1057 addendum 10): a device roster array
// carrying the definitive failure fields drove peer and
// own-device fan-out although the host stated the roster
// read failed, encrypting copies for companion devices
// from a refused list. It now degrades to the single-device
// send, like the error-only answer. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'

const SELF = '628111@s.whatsapp.net'
const SELF_D1 = '628111:1@s.whatsapp.net'
const PEER = '628222@s.whatsapp.net'
const PEER_D1 = '628222:1@s.whatsapp.net'

const makeService = (deviceRoster) => {
	const slots = []
	const signal = {
		encryptForPeer: async (peerId) => {
			slots.push(peerId)
			return { kind: 'msg', body: new Uint8Array([1]) }
		},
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
		deviceRoster
	})
	service.start()
	return { service, sent, slots }
}

const markedRoster = (entries, fields) => Object.assign([...entries], fields)

test('fix2163 control: a lawful peer roster fans out to the companion device', async () => {
	const rig = makeService(async (jid) => (jid === PEER ? [PEER, PEER_D1] : undefined))
	try {
		await rig.service.send(PEER, { text: 'halo' }, { messageId: 'ROS2163-C' })
		assert.equal(rig.slots.length, 2)
	} finally {
		rig.service.dispose()
	}
})

for (const [label, fields] of [
	['an error field', { error: 'roster read failed' }],
	['acknowledged false', { acknowledged: false }]
]) {
	test(`fix2163: a peer roster with ${label} degrades to the single device`, async () => {
		const rig = makeService(async (jid) => (jid === PEER ? markedRoster([PEER, PEER_D1], fields) : undefined))
		try {
			await rig.service.send(PEER, { text: 'halo' }, { messageId: 'ROS2163-P' })
			assert.equal(rig.slots.length, 1, 'only the addressed device was encrypted for')
		} finally {
			rig.service.dispose()
		}
	})

	test(`fix2163: an own roster with ${label} sends no companion copy`, async () => {
		const rig = makeService(async (jid) => (jid === SELF ? markedRoster([SELF, SELF_D1], fields) : undefined))
		try {
			await rig.service.send(PEER, { text: 'halo' }, { messageId: 'ROS2163-O' })
			assert.equal(rig.slots.length, 1, 'only the peer device was encrypted for')
		} finally {
			rig.service.dispose()
		}
	})
}

test('fix2163 control: a lawful own roster still sends the companion copy', async () => {
	const rig = makeService(async (jid) => (jid === SELF ? [SELF, SELF_D1] : undefined))
	try {
		await rig.service.send(PEER, { text: 'halo' }, { messageId: 'ROS2163-OC' })
		assert.equal(rig.slots.length, 2)
	} finally {
		rig.service.dispose()
	}
})

test('fix2163 contrast: an error-only roster answer degrades the same way', async () => {
	const rig = makeService(async (jid) => (jid === PEER ? { error: 'roster read failed' } : undefined))
	try {
		await rig.service.send(PEER, { text: 'halo' }, { messageId: 'ROS2163-X' })
		assert.equal(rig.slots.length, 1)
	} finally {
		rig.service.dispose()
	}
})
