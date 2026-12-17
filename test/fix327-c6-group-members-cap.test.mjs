// fix327-c6-group-members-cap.test.mjs — batch 3.0.27
// cluster C6-send items 47 (HB-955 add. 3) and 51
// (HB-1082 add. 1).
//
// Item 47: the groupMembers cap counted verbatim JID
// spellings, so 1026 spellings of two devices (leading
// zeros, device-suffix padding, hosted twins) exhausted
// the 1024 cap and a legitimate group send was refused,
// although the distribution runs per canonical session
// slot.
// Item 51: groupParticipantsOf swallowed a host throw or
// timeout into an empty list — a status post mentioning
// only that group then failed as a misleading
// broadcast-unsupported dead letter, and the group
// mention notice reported group-members-required for
// what was really a failed participant lookup.

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'

const SELF = '628111@s.whatsapp.net'
const PEER = '628222@s.whatsapp.net'
const GROUP = '120363001@g.us'

const codeOf = (err) => (err !== null && typeof err === 'object' ? err.code : undefined)

const pub = (fill) => {
	const out = new Uint8Array(33)
	out[0] = 5
	out.fill(fill, 1)
	return out
}
const goodBundle = () => ({
	signedPreKey: { keyId: 1, keyPair: { publicKey: pub(7) }, signature: new Uint8Array(64).fill(9) },
	preKeys: [{ keyId: 2, keyPair: { publicKey: pub(10) } }]
})

const makeService = (opts = {}) => {
	const ev = { fanoutFailed: [] }
	const signal = {
		encryptForPeer: async (_peerId, protoBytes) => ({ kind: 'msg', body: new Uint8Array(protoBytes) }),
		encryptForGroup: async (_groupId, protoBytes) => new Uint8Array(protoBytes),
		createGroupSession: async () => ({ keyId: 1, distributionMessage: new Uint8Array([1]) }),
		rotateGroupSession: async () => ({ keyId: 2, distributionMessage: new Uint8Array([2]) }),
		processPeerBundle: async () => {},
		decryptFromPeer: async () => buildMessageProto({ text: 'hi' }),
		decryptFromGroup: async () => buildMessageProto({ text: 'hi' }),
		processGroupDistribution: async () => {},
		resetPeer: async () => {},
		ownPreKeyBundle: async () => goodBundle(),
		identityKeyPair: async () => ({ publicKey: pub(12) }),
		registrationId: async () => 4242,
		peerSessionInfo: async () => undefined,
		loadGroupSenderKeyHolders: async () => undefined,
		saveGroupSenderKeyHolders: async () => {}
	}
	const port = {
		signal,
		identity: new IdentityMap(),
		sent: [],
		handlers: new Map(),
		sendNode(node) {
			this.sent.push(node)
		},
		sendNodeTracked: async (node) => {
			port.sent.push(node)
		},
		onNode(tag, handler) {
			if (!this.handlers.has(tag)) {
				this.handlers.set(tag, new Set())
			}
			this.handlers.get(tag).add(handler)
			return () => this.handlers.get(tag).delete(handler)
		},
		creds: () => ({ me: { id: SELF } })
	}
	const bus = new TypedBus()
	bus.on('messages.fanout-failed', (event) => ev.fanoutFailed.push(event))
	const service = new MessagesService(port, bus, {
		sleep: async () => {},
		store: new MemoryMessageStore(),
		...(opts.serviceOptions ?? {})
	})
	service.start()
	return { port, ev, service }
}

const frames = (port) => port.sent.filter((node) => node.tag === 'message')

// 1026+ verbatim spellings of two devices of one account:
// leading-zero user padding x device-suffix padding x the
// hosted/plain server twins.
const twoDeviceSpellings = () => {
	const spellings = []
	for (let zeros = 0; zeros <= 200; zeros += 1) {
		const user = `${'0'.repeat(zeros)}628222`
		for (const device of ['', ':0', ':00', ':000']) {
			for (const server of ['s.whatsapp.net', 'hosted']) {
				spellings.push(`${user}${device}@${server}`)
			}
		}
		for (const device of [':5', ':05', ':005']) {
			for (const server of ['s.whatsapp.net', 'hosted']) {
				spellings.push(`${user}${device}@${server}`)
			}
		}
	}
	return spellings
}

test('HB-955 add.3: 1026 spellings of two devices do not exhaust the groupMembers cap', async () => {
	const s = makeService()
	try {
		const members = twoDeviceSpellings()
		assert.ok(members.length >= 1026, `spelling count ${members.length}`)
		assert.equal(new Set(members).size, members.length, 'every spelling is verbatim-distinct')
		await s.service.send(GROUP, { text: 'group hello' }, { groupMembers: members })
		const groupFrame = frames(s.port).find((node) => node.attrs.to === GROUP)
		assert.ok(groupFrame !== undefined, 'the group frame left')
	} finally {
		s.service.dispose()
	}
})

test('HB-955 add.3 control: 1025 distinct devices still refuse at the cap', async () => {
	const s = makeService()
	try {
		const members = []
		for (let i = 0; i < 1025; i += 1) {
			members.push(`${628000000 + i}@s.whatsapp.net`)
		}
		await assert.rejects(
			s.service.send(GROUP, { text: 'group hello' }, { groupMembers: members }),
			(err) => codeOf(err) === 'messages/invalid-input'
		)
		assert.equal(frames(s.port).find((node) => node.attrs.to === GROUP), undefined)
	} finally {
		s.service.dispose()
	}
})

test('HB-1082 add.1: a throwing groupParticipants lookup fails the status post with its own code, no dead letter', async () => {
	const s = makeService({
		serviceOptions: {
			groupParticipants: async () => {
				throw new Error('host roster down')
			}
		}
	})
	try {
		await assert.rejects(
			s.service.send('status@broadcast', { text: 'status post' }, { statusMentions: [GROUP] }),
			(err) => codeOf(err) === 'messages/group-participants-failed'
		)
		assert.equal(s.service.deadLetters().length, 0, 'a pre-frame host lookup failure records no dead letter')
		assert.equal(frames(s.port).find((node) => node.attrs.to === 'status@broadcast'), undefined)
	} finally {
		s.service.dispose()
	}
})

test('HB-1082 add.1: a hanging groupParticipants lookup surfaces its timeout code', async () => {
	let calls = 0
	const s = makeService({
		serviceOptions: {
			lockTimeoutMs: 80,
			groupParticipants: () => {
				calls += 1
				// The audience expansion answers; the
				// notice's later lookup hangs.
				return calls === 1 ? Promise.resolve([PEER, '628333@s.whatsapp.net']) : new Promise(() => {})
			}
		}
	})
	const keepalive = setInterval(() => {}, 25)
	try {
		// The notice lookup hangs inside the send, so the
		// caller-facing lock bound may answer first; the
		// post has still left, and the notice failure
		// surfaces on the fan-out event with the lookup's
		// own timeout code.
		await s.service.send('status@broadcast', { text: 'status post' }, { statusMentions: [GROUP] }).catch((err) => {
			assert.equal(codeOf(err), 'messages/lock-timeout')
		})
		assert.ok(frames(s.port).find((node) => node.attrs.to === 'status@broadcast') !== undefined, 'the status post left')
		for (let i = 0; i < 200 && s.ev.fanoutFailed.length === 0; i += 1) {
			await new Promise((resolve) => setTimeout(resolve, 10))
		}
		assert.equal(s.ev.fanoutFailed.length, 1)
		assert.equal(s.ev.fanoutFailed[0].code, 'messages/group-participants-timeout')
	} finally {
		clearInterval(keepalive)
		s.service.dispose()
	}
})

test('HB-1082 add.1: a hanging lookup on the expansion path records no dead letter', async () => {
	const s = makeService({
		serviceOptions: {
			lockTimeoutMs: 80,
			groupParticipants: () => new Promise(() => {})
		}
	})
	const keepalive = setInterval(() => {}, 25)
	try {
		// The caller-facing lock bound may answer first;
		// either verdict is structured, and the in-flight
		// send must settle without the misleading
		// broadcast-unsupported dead letter the swallowed
		// empty expansion used to record.
		await assert.rejects(
			s.service.send('status@broadcast', { text: 'status post' }, { statusMentions: [GROUP] }),
			(err) => codeOf(err) === 'messages/group-participants-timeout' || codeOf(err) === 'messages/lock-timeout'
		)
		await new Promise((resolve) => setTimeout(resolve, 400))
		assert.equal(s.service.deadLetters().length, 0)
		assert.equal(frames(s.port).find((node) => node.attrs.to === 'status@broadcast'), undefined)
	} finally {
		clearInterval(keepalive)
		s.service.dispose()
	}
})

test('HB-1082 add.1: a malformed groupParticipants answer fails structured', async () => {
	const s = makeService({
		serviceOptions: {
			groupParticipants: async () => 'not-a-list'
		}
	})
	try {
		await assert.rejects(
			s.service.send('status@broadcast', { text: 'status post' }, { statusMentions: [GROUP] }),
			(err) => codeOf(err) === 'messages/group-participants-failed'
		)
		assert.equal(s.service.deadLetters().length, 0)
	} finally {
		s.service.dispose()
	}
})

test('HB-1082 add.1 control: a healthy participant lookup still expands the audience', async () => {
	const s = makeService({
		serviceOptions: {
			groupParticipants: async (groupJid) => (groupJid === GROUP ? [PEER, '628333@s.whatsapp.net'] : undefined)
		}
	})
	try {
		await s.service.send('status@broadcast', { text: 'status post' }, { statusMentions: [GROUP] })
		const statusFrame = frames(s.port).find((node) => node.attrs.to === 'status@broadcast')
		assert.ok(statusFrame !== undefined, 'the status post left')
		assert.equal(s.ev.fanoutFailed.length, 0)
	} finally {
		s.service.dispose()
	}
})
