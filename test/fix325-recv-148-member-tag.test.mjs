// Fix 3.0.25 regression tests — HB-698 addendum 39:
// a member-label change committed in the dispose
// window owed its announce to the redelivery, but the
// discharge replayed only the upsert and the
// reaction/delete family — never the
// group.member-tag.update event. The label sat
// committed with its event lost permanently. The
// discharge now replays the member-tag announce under
// the same gate as the original delivery. Fully
// offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { ProtoWriter } from '../dist/esm/kernel/session/index.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'

const SELF = '628111@s.whatsapp.net'
const PEER = '628222@s.whatsapp.net'
const GROUP = '120363001@g.us'

const pub = (fill) => {
	const out = new Uint8Array(33)
	out[0] = 5
	out.fill(fill, 1)
	return out
}

// Protocol message type 30: memberLabel at field 27
// (label 1, labelTimestamp 2, showAdminBadge 3).
const memberLabelProto = () => {
	const label = new ProtoWriter().stringField(1, 'Admin').varintField(2, 1700000000).boolField(3, true).finish()
	return new ProtoWriter().bytesField(12, new ProtoWriter().varintField(2, 30).bytesField(27, label).finish()).finish()
}

const makeService = (opts = {}) => {
	const signal = {
		encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([1]) }),
		encryptForGroup: async () => new Uint8Array([1]),
		createGroupSession: async () => ({ keyId: 1, distributionMessage: new Uint8Array([1]) }),
		processPeerBundle: async () => {},
		decryptFromPeer: async () => buildMessageProto({ text: 'hi' }),
		decryptFromGroup: async () => memberLabelProto(),
		processGroupDistribution: async () => {},
		resetPeer: async () => {},
		ownPreKeyBundle: async () => ({
			signedPreKey: { keyId: 1, keyPair: { publicKey: pub(7) }, signature: new Uint8Array(64).fill(9) },
			preKeys: [{ keyId: 2, keyPair: { publicKey: pub(10) } }]
		}),
		identityKeyPair: async () => ({ publicKey: pub(12) }),
		registrationId: async () => 4242,
		peerSessionInfo: async () => undefined
	}
	const port = {
		signal,
		identity: new IdentityMap(),
		sent: [],
		handlers: new Map(),
		sendNode(node) {
			this.sent.push(node)
		},
		onNode(tag, handler) {
			if (!this.handlers.has(tag)) {
				this.handlers.set(tag, new Set())
			}

			this.handlers.get(tag).add(handler)
			return () => { this.handlers.get(tag).delete(handler) } // fix2024: void ack; delete() boolean is a refused primitive ack
		},
		creds: () => ({ me: { id: SELF } }),
		inject(node) {
			const results = []
			for (const handler of [...(this.handlers.get(node.tag) ?? [])]) {
				results.push(handler(node))
			}

			return results
		}
	}
	const bus = new TypedBus()
	const ev = { upserts: [], memberTags: [] }
	bus.on('messages.upsert', (event) => ev.upserts.push(event.message))
	bus.on('group.member-tag.update', (event) => ev.memberTags.push(event))
	const service = new MessagesService(port, bus, { sleep: async () => {}, store: opts.store ?? new MemoryMessageStore(), lockTimeoutMs: 50 })
	service.start()
	return { port, ev, service }
}

const groupNode = (id) => ({
	tag: 'message',
	attrs: { from: GROUP, participant: PEER, id },
	content: [{ tag: 'enc', attrs: { v: '2', type: 'skmsg' }, content: new Uint8Array([9, 9, 9]) }]
})

test('HB-698 add. 39: a member label committed in the dispose window emits its update on discharge', async () => {
	const inner = new MemoryMessageStore()
	let service
	let disposeArmed = true
	const store = {
		upsert: async (chatId, message) => {
			if (disposeArmed) {
				disposeArmed = false
				service.dispose()
			}

			inner.upsert(chatId, message)
		},
		get: (chatId, id) => inner.get(chatId, id),
		getInbound: (chatId, id) => inner.getInbound(chatId, id)
	}
	const s = makeService({ store })
	service = s.service
	try {
		const [first] = s.port.inject(groupNode('L1'))
		await first
		assert.equal(s.ev.memberTags.length, 0, 'no member-tag update from the disposed run')
		assert.ok(inner.get(GROUP, 'L1'), 'the label committed durably')

		s.service.start()
		const [second] = s.port.inject(groupNode('L1'))
		await second
		assert.equal(s.ev.memberTags.length, 1, 'the discharge replays the member-tag update')
		assert.equal(s.ev.memberTags[0].id, GROUP)
		assert.equal(s.ev.memberTags[0].participant, PEER)
		assert.equal(s.ev.memberTags[0].label, 'Admin')
		assert.equal(s.ev.memberTags[0].showAdminBadge, true)
	} finally {
		s.service.dispose()
	}
})

test('HB-698 add. 39 control: an ordinary member label still emits on first delivery', async () => {
	const s = makeService()
	const [settled] = s.port.inject(groupNode('L2'))
	await settled
	assert.equal(s.ev.memberTags.length, 1)
	assert.equal(s.ev.memberTags[0].label, 'Admin')
	s.service.dispose()
})
