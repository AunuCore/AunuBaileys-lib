// fix325-send-binding.test.mjs — batch 3.0.25 SEND
// regressions: HB-696 addendum 4 (read-receipt participant
// for interop senders), HB-1035 addendum 27 (app-state key
// request pinned to the primary), HB-729 addendum 20
// (unknown option keys), HB-809 addendum 7 (inapplicable
// SendOptions), HB-914 addenda 12/13/14 (key-binding walk
// budget, pollVote participant, pollVote group target),
// HB-809 addendum 9 (senderKeyDistribution public send),
// HB-1079 (forward stanza type), HB-955 addendum 1
// (canonical fan-out dedup), HB-1004 addendum 291
// (noteDevices hostile roster), HB-549 addendum 17 (group
// distribution alternate slot). Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { SignalError } from '../dist/esm/kernel/errors.js'
import { buildOutgoing } from '../dist/esm/services/content.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'

const ME = '628999:5@s.whatsapp.net'
const ME_BARE = '628999@s.whatsapp.net'
const PEER = '628111@s.whatsapp.net'
const PEER_LID = '777111@lid'
const GROUP = '120363091111111111@g.us'
const instantSleep = async () => {}
const tick = async (n = 10) => {
	for (let i = 0; i < n; i += 1) await new Promise((r) => setImmediate(r))
}

class StubSignal {
	constructor() {
		this.plaintext = buildOutgoing({ text: 'halo' }).protoBytes
		this.encryptSlots = []
		this.noSessionSlots = new Set()
	}
	async encryptForPeer(peerId, protoBytes) {
		this.encryptSlots.push(peerId)
		if (this.noSessionSlots.has(peerId)) throw new SignalError('no-session', 'no session for slot')
		return { kind: 'msg', body: protoBytes }
	}
	async encryptForGroup(_g, plaintext) {
		return plaintext
	}
	async createGroupSession() {
		return { distributionMessage: new Uint8Array([1, 2, 3]), keyId: 42 }
	}
	async rotateGroupSession() {
		return { distributionMessage: new Uint8Array([1, 2, 3]), keyId: 43 }
	}
	async processPeerBundle() {}
	async processGroupDistribution() {}
	async decryptFromPeer() {
		return this.plaintext
	}
	async decryptFromGroup() {
		return this.plaintext
	}
	async resetPeer() {}
	async peerSessionInfo() {
		return undefined
	}
	async ownPreKeyBundle() {
		const pub = (fill) => {
			const out = new Uint8Array(33)
			out[0] = 5
			out.fill(fill, 1)
			return out
		}
		return {
			signedPreKey: { keyId: 1, keyPair: { publicKey: pub(7), privateKey: new Uint8Array(32).fill(8) }, signature: new Uint8Array(64).fill(9) },
			preKeys: [{ keyId: 2, keyPair: { publicKey: pub(10), privateKey: new Uint8Array(32).fill(11) } }]
		}
	}
	async identityKeyPair() {
		const out = new Uint8Array(33)
		out[0] = 5
		out.fill(12, 1)
		return { publicKey: out, privateKey: new Uint8Array(32).fill(13) }
	}
	async registrationId() {
		return 4242
	}
	async generatePreKeys() {
		return []
	}
	async generateSignedPreKey() {
		return (await this.ownPreKeyBundle()).signedPreKey
	}
}

class FakePort {
	constructor(signal) {
		this.signal = signal
		this.identity = new IdentityMap()
		this.sent = []
		this.handlers = new Map()
		this.appStateHandler = undefined
	}
	sendNode(node) {
		this.sent.push(node)
		return undefined
	}
	onNode(tag, handler) {
		let set = this.handlers.get(tag)
		if (!set) {
			set = new Set()
			this.handlers.set(tag, set)
		}
		set.add(handler)
		return () => set.delete(handler)
	}
	onAppStateKeyRequest(handler) {
		this.appStateHandler = handler
		return () => {
			this.appStateHandler = undefined
		}
	}
	state() {
		return 'registered'
	}
	creds() {
		return { me: { id: ME } }
	}
	async query() {
		return { tag: 'iq', attrs: { type: 'result' }, content: [] }
	}
	messages() {
		return this.sent.filter((n) => n.tag === 'message')
	}
}

const makeRig = (extraOptions = {}, store = new MemoryMessageStore()) => {
	const signal = new StubSignal()
	const port = new FakePort(signal)
	const service = new MessagesService(port, new TypedBus(), { store, sleep: instantSleep, ...extraOptions })
	service.start()
	return { signal, port, service, store }
}

const pollVoteContent = (pollKey) => ({
	pollVote: { pollKey, encPayload: new Uint8Array([1, 2, 3]), encIv: new Uint8Array(12), senderTimestampMs: 1700000000000 }
})

test('HB-1035 addendum 27: the app-state key request goes to the primary alone', async () => {
	const rig = makeRig({
		deviceRoster: async (jid) => (jid === ME_BARE ? [ME_BARE, '628999:1@s.whatsapp.net', '628999:2@s.whatsapp.net'] : [])
	})
	const { signal, port } = rig
	rig.service.noteDevices(ME_BARE, [ME_BARE, '628999:1@s.whatsapp.net', '628999:2@s.whatsapp.net'])
	port.appStateHandler([new Uint8Array([9, 9])])
	await tick(20)
	assert.deepEqual(signal.encryptSlots, ['628999.0'], 'exactly one encryption, for the primary slot')
	assert.equal(port.messages().length, 1, 'exactly one frame leaves')
	assert.equal(port.messages()[0].attrs.to, ME_BARE)
	rig.service.dispose()
})

test('HB-696 addendum 4: a ghost sender from a corrupt record is never stamped as participant', async () => {
	const store = new MemoryMessageStore()
	const rig = makeRig({}, store)
	await store.upsert(GROUP, {
		id: 'F325-R1',
		chatId: GROUP,
		fromMe: false,
		from: 'ghost@g.us',
		timestamp: 1700000000,
		content: { text: 'hi' }
	})
	const sent = await rig.service.readMessages(GROUP, ['F325-R1'])
	assert.equal(sent, 1, 'one receipt sent')
	const receipt = rig.port.sent.find((n) => n.tag === 'receipt')
	assert.ok(receipt !== undefined, 'a receipt node left')
	assert.equal(receipt.attrs.participant, undefined, 'the ghost sender is not stamped onto the wire')
	// Control: a digit-user sender is stamped.
	await store.upsert(GROUP, {
		id: 'F325-R2',
		chatId: GROUP,
		fromMe: false,
		from: '628222@s.whatsapp.net',
		timestamp: 1700000000,
		content: { text: 'hi' }
	})
	await rig.service.readMessages(GROUP, ['F325-R2'])
	const receipts = rig.port.sent.filter((n) => n.tag === 'receipt')
	assert.equal(receipts[receipts.length - 1].attrs.participant, '628222@s.whatsapp.net', 'control: a digit-user sender is stamped')
	rig.service.dispose()
})

test('HB-729 addendum 20: unknown option keys are refused at both boundaries', async () => {
	const signal = new StubSignal()
	const port = new FakePort(signal)
	assert.throws(
		() => new MessagesService(port, new TypedBus(), { store: new MemoryMessageStore(), sleep: instantSleep, lockTimoutMs: 5 }),
		(error) => error.code === 'messages/invalid-input'
	)
	const rig = makeRig()
	await assert.rejects(
		rig.service.send(PEER, { text: 'x' }, { messageId: 'F325-U1', viewOnse: 'v2' }),
		(error) => error.code === 'messages/invalid-input'
	)
	assert.equal(rig.port.messages().length, 0, 'no frame leaves on a typo key')
	rig.service.dispose()
})

test('HB-809 addendum 7: inapplicable send options are refused pre-lock', async () => {
	const rig = makeRig()
	await assert.rejects(
		rig.service.send(PEER, { text: 'x' }, { messageId: 'F325-A1', statusAudience: ['628222@s.whatsapp.net'] }),
		(error) => error.code === 'messages/invalid-input'
	)
	await assert.rejects(
		rig.service.send(GROUP, { text: 'x' }, { messageId: 'F325-A2', groupMembers: [PEER], peerBundle: { signedPreKey: {}, preKeys: [] } }),
		(error) => error.code === 'messages/invalid-input'
	)
	await assert.rejects(
		rig.service.send(GROUP, { text: 'x' }, { messageId: 'F325-A3', groupMembers: [PEER], peerDevices: [PEER] }),
		(error) => error.code === 'messages/invalid-input'
	)
	assert.equal(rig.port.messages().length, 0, 'no frame leaves')
	assert.equal(rig.service.deadLetters().length, 0, 'no dead letter for caller input')
	rig.service.dispose()
})

test('HB-914 addendum 14: a poll vote addressed to a group is refused', async () => {
	const rig = makeRig()
	await assert.rejects(
		rig.service.send(GROUP, pollVoteContent({ chat: GROUP, id: 'P1', participant: PEER }), { messageId: 'F325-P1', groupMembers: [PEER] }),
		(error) => error.code === 'messages/invalid-input'
	)
	assert.equal(rig.port.messages().length, 0, 'the vote is never group-encrypted')
	rig.service.dispose()
})

test('HB-914 addendum 13: a group poll key without a participant binds to nobody', async () => {
	const rig = makeRig()
	await assert.rejects(
		rig.service.send(PEER, pollVoteContent({ chat: GROUP, id: 'P1' }), { messageId: 'F325-P2' }),
		(error) => error.code === 'messages/invalid-input'
	)
	// Control: naming the creator binds and sends.
	const sent = await rig.service.send(PEER, pollVoteContent({ chat: GROUP, id: 'P1', participant: PEER }), { messageId: 'F325-P3' })
	assert.ok(sent.id, 'control: a creator-bound vote sends')
	rig.service.dispose()
})

test('HB-809 addendum 9: senderKeyDistribution cannot leave through the public send', async () => {
	const rig = makeRig()
	const content = { senderKeyDistribution: { groupId: GROUP, distribution: new Uint8Array([7, 7, 7]) } }
	await assert.rejects(rig.service.send(PEER, content, { messageId: 'F325-S1' }), (error) => error.code === 'messages/invalid-input')
	await assert.rejects(
		rig.service.send(GROUP, content, { messageId: 'F325-S2', groupMembers: [PEER] }),
		(error) => error.code === 'messages/invalid-input'
	)
	assert.equal(rig.port.messages().length, 0, 'no chain material leaves')
	rig.service.dispose()
})

test('HB-1079: a forwarded image carries the media stanza type', async () => {
	const rig = makeRig()
	const image = {
		image: {
			url: 'https://mmg.whatsapp.net/m/abc',
			directPath: '/m/abc',
			mediaKey: new Uint8Array(32).fill(3),
			mimetype: 'image/jpeg',
			fileSha256: new Uint8Array(32).fill(4),
			fileEncSha256: new Uint8Array(32).fill(5),
			fileLength: 1234
		}
	}
	await rig.service.send(PEER, { forward: { content: image } }, { messageId: 'F325-F1' })
	const frame = rig.port.messages()[0]
	assert.ok(frame !== undefined, 'the forward left')
	assert.equal(frame.attrs.type, 'media', 'the stanza type is the inner content type')
	rig.service.dispose()
})

test('HB-914 addendum 12: padding cannot spend the key-binding walk before a nested key', async () => {
	const rig = makeRig()
	const padding = Array.from({ length: 5000 }, () => ({}))
	const content = {
		forward: {
			padding,
			content: {
				reaction: {
					key: { chat: '628333@s.whatsapp.net', id: 'Q1' },
					text: '👍',
					senderTimestampMs: 1700000000000
				}
			}
		}
	}
	await assert.rejects(rig.service.send(PEER, content, { messageId: 'F325-W1' }), (error) => error.code === 'messages/invalid-input')
	assert.equal(rig.port.messages().length, 0, 'the mismatched reaction key never frames')
	rig.service.dispose()
})

test('HB-955 addendum 1: PN and LID spellings of one device encrypt once', async () => {
	const rig = makeRig()
	rig.port.identity.link(PEER, PEER_LID)
	await rig.service.send(PEER, { text: 'x' }, { messageId: 'F325-D1', peerDevices: [PEER, PEER_LID] })
	const slots = rig.signal.encryptSlots.filter((s) => s.startsWith('628111') || s.startsWith('777111'))
	assert.equal(new Set(slots).size, slots.length, 'no slot encrypts twice')
	assert.equal(slots.length, 1, 'the two spellings are one device entry')
	rig.service.dispose()
})

test('HB-1004 addendum 291: a hostile roster iterator is ignored whole, never raw', async () => {
	const rig = makeRig()
	const hostile = ['628111:1@s.whatsapp.net']
	hostile[Symbol.iterator] = () => {
		throw new TypeError('hostile iterator')
	}
	assert.doesNotThrow(() => rig.service.noteDevices(PEER, hostile))
	const sent = await rig.service.send(PEER, { text: 'x' }, { messageId: 'F325-N1' })
	assert.ok(sent.id, 'the send proceeds on the single-device fallback')
	rig.service.dispose()
})

test('HB-549 addendum 17: group distribution falls back to the alternate-form slot', async () => {
	const rig = makeRig()
	rig.port.identity.link(PEER, PEER_LID)
	// Canonical slot (PN .0) and its legacy candidate
	// (.1) have no session; the qualified LID slot does.
	rig.signal.noSessionSlots.add('628111.0')
	rig.signal.noSessionSlots.add('628111.1')
	rig.signal.noSessionSlots.add('628111')
	rig.signal.noSessionSlots.add('777111')
	// fix1775: the alternate form's legacy slot is walked
	// before its per-device slot — mark it sessionless too so
	// this test still exercises the per-device fallback.
	rig.signal.noSessionSlots.add('lid-777111.1')
	const sent = await rig.service.send(GROUP, { text: 'x' }, { messageId: 'F325-G1', groupMembers: [PEER] })
	assert.ok(sent.id, 'the group send resolves through the alternate slot')
	assert.ok(rig.signal.encryptSlots.includes('lid-777111.0'), 'the alternate slot was encrypted for')
	rig.service.dispose()
})
