// Fix 3.0.21 regression tests — HB-1052: protocol type 30
// (GROUP_MEMBER_LABEL_CHANGE) had no parse arm, so a legitimate
// member-label stanza was reported as a decrypt failure and never
// committed, receipted or announced; ContextInfo field 62 (the
// sender's member label on ordinary messages) was dropped at
// parse; and the send side had no memberLabel kind. Type 30 now
// parses to the memberLabel content kind, commits and receipts
// through the ordinary locked pipeline, and emits
// group.member-tag.update naming the authenticated sender; field
// 62 is carried through parse, store and relay.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { buildMessageProto, parseMessageProto } from '../dist/esm/services/message-proto.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'

const SELF = '628111@s.whatsapp.net'
const PEER = '628222@s.whatsapp.net'
const GROUP = '120363001@g.us'

const settle = (ms = 60) => new Promise((resolve) => setTimeout(resolve, ms))
const waitFor = async (predicate, label) => {
	for (let i = 0; i < 200; i++) {
		if (predicate()) {
			return
		}

		await settle(10)
	}

	throw new Error(`timed out waiting for ${label}`)
}

const varint = (n) => {
	const out = []
	let value = n
	do {
		let byte = value % 128
		value = Math.floor(value / 128)
		if (value > 0) {
			byte += 128
		}

		out.push(byte)
	} while (value > 0)

	return out
}
const fVar = (num, val) => [...varint(num * 8), ...varint(val)]
const fBytes = (num, bytes) => [...varint(num * 8 + 2), ...varint(bytes.length), ...bytes]
const fStr = (num, text) => fBytes(num, [...new TextEncoder().encode(text)])
const cat = (...parts) => new Uint8Array(parts.flat())

// Message{ protocolMessage(12){ type(2)=30, memberLabel(27){ label(1), labelTimestamp(2), showAdminBadge(3) } } }
const memberLabelProto = (label) =>
	cat(fBytes(12, [...fVar(2, 30), ...fBytes(27, [...fStr(1, label), ...fVar(2, 1765000000), ...fVar(3, 1)])]))
// Message{ extendedTextMessage(6){ text(1), contextInfo(17){ memberLabel(62){ label(1) }, forwardingScore(21)=7 } } }
const textWithCtxLabelProto = (label) =>
	cat(fBytes(6, [...fStr(1, 'halo grup'), ...fBytes(17, [...fBytes(62, [...fStr(1, label)]), ...fVar(21, 7)])]))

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
	const plaintext = buildMessageProto({ text: 'hi' })
	const signal = {
		encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([1]) }),
		encryptForGroup: async () => new Uint8Array([1]),
		createGroupSession: async () => ({ keyId: 1, distributionMessage: new Uint8Array([1]) }),
		processPeerBundle: async () => {},
		decryptFromPeer: async () => plaintext,
		decryptFromGroup: async () => plaintext,
		processGroupDistribution: async () => {},
		resetPeer: async () => {},
		ownPreKeyBundle: async () => goodBundle(),
		identityKeyPair: async () => ({ publicKey: pub(12) }),
		registrationId: async () => 4242,
		peerSessionInfo: async () => undefined,
		...(opts.signal ?? {})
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
			return () => this.handlers.get(tag).delete(handler)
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
	const ev = { upsert: [], decryptFail: [], memberTag: [] }
	bus.on('messages.upsert', (event) => ev.upsert.push(event.message))
	bus.on('messages.decrypt-failure', (event) => ev.decryptFail.push(event))
	bus.on('group.member-tag.update', (event) => ev.memberTag.push(event))
	const store = new MemoryMessageStore()
	const service = new MessagesService(port, bus, { sleep: async () => {}, store })
	service.start()
	return { port, ev, service, store }
}

const deliveryReceipts = (port) => port.sent.filter((node) => node.tag === 'receipt' && node.attrs?.type === undefined)
const groupNode = (id) => ({
	tag: 'message',
	attrs: { from: GROUP, participant: PEER, id },
	content: [{ tag: 'enc', attrs: { v: '2', type: 'skmsg' }, content: new Uint8Array([9, 9, 9]) }]
})

test('HB-1052: protocol type 30 parses to the memberLabel kind with sanitised facts', () => {
	const parsed = parseMessageProto(memberLabelProto('TAGLABEL'))
	assert.deepEqual(parsed.content, {
		memberLabel: { label: 'TAGLABEL', labelTimestamp: 1765000000, showAdminBadge: true }
	})
})

test('HB-1052: a type 30 stanza commits, receipts and emits group.member-tag.update for the sender', async () => {
	const s = makeService({ signal: { decryptFromGroup: async () => memberLabelProto('TAGLABEL') } })
	s.port.inject(groupNode('ML1'))
	await waitFor(() => s.ev.upsert.length === 1, 'type 30 commits')
	const stored = await s.store.get(GROUP, 'ML1')
	assert.ok(stored !== undefined, 'the label message is stored')
	assert.equal(deliveryReceipts(s.port).length, 1, 'the delivery receipt leaves after commit')
	assert.equal(s.ev.decryptFail.length, 0, 'no decrypt failure is reported for a legitimate label')
	assert.equal(s.ev.memberTag.length, 1, 'the member-tag event fires')
	assert.equal(s.ev.memberTag[0].id, GROUP)
	assert.equal(s.ev.memberTag[0].participant, PEER, 'the participant is the authenticated stanza sender')
	assert.equal(s.ev.memberTag[0].label, 'TAGLABEL')
	s.service.dispose()
})

test('HB-1052: ContextInfo field 62 surfaces on the parsed and stored content', async () => {
	const parsed = parseMessageProto(textWithCtxLabelProto('TAGLABEL'))
	assert.equal(parsed.forwardingScore, 7, 'control: field 21 still surfaces')
	assert.equal(parsed.content.extendedText.memberLabel?.label, 'TAGLABEL', 'field 62 surfaces on the content')
	const s = makeService({ signal: { decryptFromGroup: async () => textWithCtxLabelProto('TAGLABEL') } })
	s.port.inject(groupNode('TX1'))
	await waitFor(() => s.ev.upsert.length === 1, 'text commits')
	assert.equal(s.ev.upsert[0].content.extendedText.memberLabel?.label, 'TAGLABEL', 'the stored record carries the label')
	s.service.dispose()
})

test('HB-1052: the send side builds the memberLabel kind and it round-trips', () => {
	const bytes = buildMessageProto({ memberLabel: { label: 'TAGLABEL', labelTimestamp: 1765000000, showAdminBadge: true } })
	const parsed = parseMessageProto(bytes)
	assert.deepEqual(parsed.content, {
		memberLabel: { label: 'TAGLABEL', labelTimestamp: 1765000000, showAdminBadge: true }
	})
})

test('HB-1052: the group send path carries the memberLabel kind', async () => {
	const s = makeService()
	const sent = await s.service.send(GROUP, { memberLabel: { label: 'TAGLABEL' } }, { groupMembers: [PEER] })
	assert.ok(sent.id.length > 0, 'the send completes')
	const frame = s.port.sent.find((node) => node.tag === 'message' && node.attrs?.to === GROUP)
	assert.ok(frame !== undefined, 'a group frame leaves')
	s.service.dispose()
})

test('HB-1052: a context label re-encodes on relay (field 62 parity)', () => {
	const parsed = parseMessageProto(textWithCtxLabelProto('TAGLABEL'))
	const rebuilt = buildMessageProto(parsed.content)
	const reparsed = parseMessageProto(rebuilt)
	assert.equal(reparsed.content.extendedText.memberLabel?.label, 'TAGLABEL')
})

test('HB-1052: a hostile label is refused structurally at build and at parse', () => {
	assert.throws(
		() => buildMessageProto({ memberLabel: { label: 'bad\u0007label' } }),
		(err) => err.code === 'content/invalid-member-label'
	)
	assert.throws(
		() => parseMessageProto(memberLabelProto('x'.repeat(300))),
		(err) => err.code === 'content/unknown-shape'
	)
	assert.throws(
		() => parseMessageProto(cat(fBytes(12, [...fVar(2, 30)]))),
		(err) => err.code === 'content/unknown-shape',
		'type 30 without a memberLabel payload stays an unknown shape'
	)
})
