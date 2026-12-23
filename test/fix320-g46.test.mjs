// fix320-g46.test.mjs — batch 3.0.20 group G46 (run-2750, focus 1
// messages-send/relay) regressions, items 632-650: the surfaced
// ack-rejection mark retiring on a same-id re-send flush
// (HB-1043 addendum 1), distribution-frame ack rejections
// un-recording the member (HB-1043 addendum 2), quoted.chat and
// key.participant binding to the send target (HB-914 addendum
// 6), the self-send no-credentials gate (HB-790 addendum 6),
// observable bare-mirror commit failures with a guard fallback
// (HB-737 addendum 7), createPoll result validation and copy
// (HB-1004 addendum 172), postStatus sendNode adoption (HB-676
// addendum 93), relay-extras JID binding (HB-858 addendum 5),
// canonical scheduled registry keys (HB-795 addendum 35),
// canonical poll identity (HB-795 addendum 36), newsletter
// status JID binding (HB-858 addendum 6), the MediaService
// dispose guard (HB-698 addendum 34), encoder locator agreement
// (HB-878 addendum 19), send-queue target binding and canonical
// pacing keys (HB-858 addendum 7), status author digit binding
// (HB-858 addendum 8), viewStatus sendNode adoption (HB-676
// addendum 95), relay sender failure wrapping (HB-676 addendum
// 94), photo-reaction upload copies and guarded sticker lists
// (HB-1004 addendum 173), and the dispose-owned photo-reaction
// pacing sleep (HB-996 addendum 1). Fully offline.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { KernelError } from '../dist/esm/kernel/errors.js'
import { MediaService } from '../dist/esm/services/media.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'
import { ChannelStatusService, buildNewsletterStatusNode, makeNewsletterStatusSender } from '../dist/esm/services/newsletter-status.js'
import { PhotoReactions } from '../dist/esm/services/photo-reactions.js'
import { PollManager, sha256HexOf } from '../dist/esm/services/poll.js'
import { sendLocationButtonCard, sendStickerReaction, sendViewOnceText } from '../dist/esm/services/relay-extras.js'
import { ScheduledMessageRegistry, buildUnscheduleProtocolMessage, generateRevealKey } from '../dist/esm/services/scheduled.js'
import { SendQueue } from '../dist/esm/services/send-queue.js'
import { buildStatusReactionPlan, buildStatusViewReceiptNode, makeUserStatusInteractor } from '../dist/esm/services/status-interactions.js'

const SELF = '628111@s.whatsapp.net'
const PEER = '628222@s.whatsapp.net'
const PEER_DEV = '628222:5@s.whatsapp.net'
const MEMBER = '628333@s.whatsapp.net'
const OTHER = '628444@s.whatsapp.net'
const GROUP = '120363001@g.us'

const tick = (ms = 60) => new Promise((resolve) => setTimeout(resolve, ms))
const hasCode = (code) => (err) => err instanceof KernelError && err.code === code

let unhandledCount = 0
process.on('unhandledRejection', () => {
	unhandledCount += 1
})

const makeHarness = (over = {}) => {
	const bus = new TypedBus()
	const events = []
	for (const name of ['messages.dead-letter', 'messages.send-rejected', 'messages.commit-failed-after-send', 'messages.distribution-failed']) {
		bus.on(name, (payload) => events.push({ name, payload }))
	}

	const sent = []
	const handlers = new Map()
	const signal = {
		encryptForPeer: async (peerId, protoBytes) => {
			const noSession = (over.noSessionForSelf === true && peerId.includes('628111')) ||
				(Array.isArray(over.noSessionPeers) && over.noSessionPeers.some((needle) => peerId.includes(needle)))
			if (noSession) {
				const { SignalError } = await import('../dist/esm/kernel/errors.js')
				throw new SignalError('encrypt-failed', 'No session record')
			}

			return { kind: 'msg', body: new Uint8Array(protoBytes) }
		},
		encryptForGroup: async (_group, protoBytes) => new Uint8Array(protoBytes),
		createGroupSession: async () => ({ distributionMessage: new Uint8Array([1, 2, 3]), keyId: 1 }),
		rotateGroupSession: async () => ({ distributionMessage: new Uint8Array([4, 5, 6]), keyId: 2 }),
		processPeerBundle: async () => {},
		decryptFromPeer: async () => new Uint8Array([0x0a, 0]),
		decryptFromGroup: async () => new Uint8Array([0x0a, 0]),
		resetPeer: async () => {},
		processGroupDistribution: async () => {},
		ownPreKeyBundle: async () => ({}),
		identityKeyPair: async () => ({}),
		registrationId: async () => 4242,
		peerSessionInfo: async () => undefined
	}
	const port = {
		signal,
		identity: new IdentityMap(),
		sendNode: (node) => { sent.push(node) }, // fix1983: void ack; push() number is a refused primitive ack
		sendNodeTracked: async (node) => {
			sent.push(node)
		},
		creds: over.creds ?? (() => ({ me: { id: SELF } })),
		onNode: (tag, handler) => {
			if (!handlers.has(tag)) {
				handlers.set(tag, new Set())
			}

			handlers.get(tag).add(handler)
			return () => { handlers.get(tag).delete(handler) } // fix2024: void ack; delete() boolean is a refused primitive ack
		}
	}
	const svc = new MessagesService(port, bus, { sleep: async () => {}, ...(over.store ? { store: over.store } : {}) })
	svc.start()
	const inject = (node) => {
		for (const handler of [...(handlers.get(node.tag) ?? [])]) {
			handler(node)
		}
	}
	return { svc, sent, events, inject }
}

const ackError = (from, id, code = '463') => ({
	tag: 'ack',
	attrs: { class: 'message', id, from, t: '1700000000' },
	content: [{ tag: 'error', attrs: { code, text: 'unreachable' } }]
})
const messageFrames = (sent) => sent.filter((node) => node.tag === 'message')
const rejectedEvents = (h) => h.events.filter((e) => e.name === 'messages.send-rejected')

// ---- HB-1043 addendum 1 (632): surfaced mark retires on re-send flush ----

test('HB-1043 addendum 1 fix320-ack-resend-second-rejection: a same-id re-send surfaces its own ack rejection', async () => {
	const h = makeHarness()
	await h.svc.send(PEER, { text: 'hello' }, { messageId: 'ACK1' })
	h.inject(ackError(PEER, 'ACK1'))
	await tick()
	assert.equal(rejectedEvents(h).length, 1)
	assert.equal(h.svc.deadLetters().length, 1)

	// A repeated ack for the same frame still surfaces once.
	h.inject(ackError(PEER, 'ACK1'))
	await tick()
	assert.equal(rejectedEvents(h).length, 1, 'a repeated ack without a re-send records nothing twice')

	// The legitimate identical re-send under the same id flushes a
	// new frame; its own rejection must surface like the first.
	await h.svc.send(PEER, { text: 'hello' }, { messageId: 'ACK1' })
	h.inject(ackError(PEER, 'ACK1', '479'))
	await tick()
	assert.equal(messageFrames(h.sent).length, 2)
	assert.equal(rejectedEvents(h).length, 2, 'the second frame rejection surfaces')
	assert.equal(h.svc.deadLetters().length, 2)
	assert.deepEqual(
		rejectedEvents(h).map((e) => e.payload.stanzaCode),
		['463', '479']
	)
	h.svc.dispose()
})

// ---- HB-1043 addendum 2 (633): distribution ack rejection un-records the member ----

test('HB-1043 addendum 2 fix320-distribution-ack-rejection: a rejected distribution frame un-records the member and re-distributes', async () => {
	const h = makeHarness()
	await h.svc.send(GROUP, { text: 'group hello' }, { messageId: 'G1', groupMembers: [MEMBER] })
	const distFrames = () => messageFrames(h.sent).filter((f) => f.attrs.to === MEMBER)
	const groupFrames = () => messageFrames(h.sent).filter((f) => f.attrs.to === GROUP)
	assert.equal(distFrames().length, 1)
	const distId = distFrames()[0].attrs.id

	h.inject(ackError(MEMBER, distId))
	await tick()
	const distFailed = h.events.filter((e) => e.name === 'messages.distribution-failed')
	assert.equal(distFailed.length, 1, 'the distribution rejection surfaces')
	assert.equal(distFailed[0].payload.chatId, GROUP)
	assert.equal(distFailed[0].payload.member, MEMBER)
	assert.equal(distFailed[0].payload.code, 'messages/server-rejected')

	// The member left the delivery record: the next group send
	// re-distributes before its ciphertext leaves.
	await h.svc.send(GROUP, { text: 'group again' }, { messageId: 'G2', groupMembers: [MEMBER] })
	assert.equal(distFrames().length, 2, 'the next group send re-distributes to the un-recorded member')
	assert.equal(groupFrames().length, 2)

	// A repeated ack for the same distribution frame records nothing twice.
	h.inject(ackError(MEMBER, distId, '479'))
	await tick()
	assert.equal(h.events.filter((e) => e.name === 'messages.distribution-failed').length, 1)
	h.svc.dispose()
})

// ---- HB-914 addendum 6 (634): quoted.chat + key.participant binding ----

test('HB-914 addendum 6 fix320-quoted-participant-binding: quoted chats and key participants bind to the send target', async () => {
	const h = makeHarness()
	await assert.rejects(
		h.svc.send(PEER, { extendedText: { text: 'reply', quoted: { id: 'Q1', chat: OTHER, sender: OTHER, stub: { text: 'fabricated quote' } } } }, { messageId: 'QT1' }),
		hasCode('messages/invalid-input'),
		'a cross-chat quoted reference is refused'
	)
	await assert.rejects(
		h.svc.send(PEER, { forward: { content: { extendedText: { text: 'x', quoted: { id: 'Q2', chat: OTHER, sender: OTHER } } } } }, { messageId: 'QT2' }),
		hasCode('messages/invalid-input'),
		'a quoted reference inside a forward is bound too'
	)
	await assert.rejects(
		h.svc.send(
			PEER,
			{ extendedText: { text: 'reply', quoted: { id: 'Q3', chat: PEER, sender: PEER, stub: { extendedText: { text: 'inner', quoted: { id: 'Q4', chat: OTHER, sender: OTHER } } } } } },
			{ messageId: 'QT3' }
		),
		hasCode('messages/invalid-input'),
		'a quoted reference nested in a quoted stub is bound too'
	)
	await assert.rejects(
		h.svc.send(PEER, { reaction: { key: { chat: PEER, id: 'X1', participant: OTHER }, text: '👍' } }, { messageId: 'QT4' }),
		hasCode('messages/invalid-input'),
		'a third-party participant on a 1:1 reaction is refused'
	)
	await assert.rejects(
		h.svc.send(GROUP, { reaction: { key: { chat: GROUP, id: 'X2', participant: OTHER }, text: '👍' } }, { messageId: 'QT5', groupMembers: [MEMBER] }),
		hasCode('messages/invalid-input'),
		'a non-member participant on a group reaction is refused'
	)
	assert.equal(messageFrames(h.sent).length, 0, 'no refused send left a frame')

	// Bound shapes still send.
	await h.svc.send(PEER, { extendedText: { text: 'reply', quoted: { id: 'Q5', chat: PEER, sender: PEER } } }, { messageId: 'QT6' })
	await h.svc.send(PEER, { reaction: { key: { chat: PEER, id: 'X3', participant: PEER }, text: '👍' } }, { messageId: 'QT7' })
	await h.svc.send(PEER, { reaction: { key: { chat: PEER, id: 'X4', participant: SELF }, text: '👍' } }, { messageId: 'QT8' })
	await h.svc.send(GROUP, { reaction: { key: { chat: GROUP, id: 'X5', participant: MEMBER }, text: '👍' } }, { messageId: 'QT9', groupMembers: [MEMBER] })
	await h.svc.send(GROUP, { extendedText: { text: 'reply', quoted: { id: 'Q6', chat: GROUP, sender: MEMBER } } }, { messageId: 'QT10', groupMembers: [MEMBER] })
	assert.ok(messageFrames(h.sent).length >= 5, 'bound quoted and participant shapes send')
	h.svc.dispose()
})

// ---- HB-790 addendum 6 (635): self-send no-credentials gate ----

test('HB-790 addendum 6 fix320-self-send-no-credentials: unreadable creds refuse user sends as no-credentials, never no-session', async () => {
	const throwing = makeHarness({ creds: () => { throw new Error('creds boom') }, noSessionForSelf: true })
	await assert.rejects(throwing.svc.send(SELF, { text: 'to self' }, { messageId: 'SS1' }), hasCode('messages/no-credentials'))
	assert.equal(throwing.svc.deadLetters().length, 0, 'no dead letter for a credentials condition')
	assert.equal(messageFrames(throwing.sent).length, 0)
	// Narrowed refusal: a peer send whose encryption succeeds
	// is proven not-self (no session with ourselves can
	// exist), so the recorded unreadable-creds degradation
	// still delivers and commits from ''.
	const peerStored = await throwing.svc.send(PEER, { text: 'to peer' }, { messageId: 'SS2' })
	assert.equal(peerStored.from, '')
	throwing.svc.dispose()

	// A peer with no session under unreadable creds cannot be
	// proven not-self either: the credentials verdict names
	// the actionable condition, still with no dead letter.
	const peerNoSession = makeHarness({ creds: () => { throw new Error('creds boom') }, noSessionPeers: ['628222'] })
	await assert.rejects(peerNoSession.svc.send(PEER, { text: 'to peer' }, { messageId: 'SS6' }), hasCode('messages/no-credentials'))
	assert.equal(peerNoSession.svc.deadLetters().length, 0)
	peerNoSession.svc.dispose()

	// Control: with readable creds the same missing session
	// keeps its honest no-session verdict and dead letter.
	const healthyNoSession = makeHarness({ noSessionPeers: ['628222'] })
	await assert.rejects(healthyNoSession.svc.send(PEER, { text: 'to peer' }, { messageId: 'SS7' }), hasCode('messages/no-session'))
	assert.equal(healthyNoSession.svc.deadLetters().length, 1)
	healthyNoSession.svc.dispose()

	const emptyId = makeHarness({ creds: () => ({ me: { id: '' } }), noSessionForSelf: true })
	await assert.rejects(emptyId.svc.send(SELF, { text: 'to self' }, { messageId: 'SS3' }), hasCode('messages/no-credentials'))
	assert.equal(emptyId.svc.deadLetters().length, 0)
	emptyId.svc.dispose()

	const healthy = makeHarness({ noSessionForSelf: true })
	await assert.rejects(healthy.svc.send(SELF, { text: 'to self' }, { messageId: 'SS4' }), hasCode('messages/self-send-unsupported'), 'readable creds keep the self-send verdict')
	await healthy.svc.send(PEER, { text: 'to peer' }, { messageId: 'SS5' })
	healthy.svc.dispose()
})

// ---- HB-737 addendum 7 (636): mirror failure observable + guard fallback ----

test('HB-737 addendum 7 fix320-mirror-failure-observable: a failed bare mirror emits and the duplicate guard stays able to judge', async () => {
	const inner = new MemoryMessageStore()
	let bareFailuresLeft = 1
	const store = {
		upsert(chatId, message) {
			if (chatId === PEER && bareFailuresLeft > 0) {
				bareFailuresLeft -= 1
				throw new Error('store boom')
			}

			inner.upsert(chatId, message)
		},
		get(chatId, id) {
			return inner.get(chatId, id)
		},
		getInbound(chatId, id) {
			return inner.getInbound(chatId, id)
		}
	}
	const h = makeHarness({ store })
	await h.svc.send(PEER_DEV, { text: 'one' }, { messageId: 'M1' })
	const commitFailed = h.events.filter((e) => e.name === 'messages.commit-failed-after-send')
	assert.equal(commitFailed.length, 1, 'the mirror failure is observable')
	assert.equal(commitFailed[0].payload.chatId, PEER)
	assert.equal(commitFailed[0].payload.id, 'M1')
	assert.equal(inner.get(PEER, 'M1'), undefined, 'the mirror record is absent')

	await assert.rejects(
		h.svc.send(PEER, { text: 'two' }, { messageId: 'M1' }),
		hasCode('messages/duplicate-message-id'),
		'the guard fallback refuses different content under the same id from the bare form'
	)
	assert.equal(messageFrames(h.sent).length, 1, 'no second frame left')

	// The identical re-send stays legitimate, and its mirror
	// landing retires the fallback.
	await h.svc.send(PEER, { text: 'one' }, { messageId: 'M1' })
	assert.equal(messageFrames(h.sent).length, 2)
	assert.notEqual(inner.get(PEER, 'M1'), undefined, 'the mirror landed on the re-send')
	h.svc.dispose()
})

// ---- HB-1004 addendum 172 (637): createPoll result validation + copy ----

test('HB-1004 addendum 172 fix320-createpoll-return-copy: createPoll validates the send result and returns a copy', async () => {
	const fake = { send: async () => ({ id: 'P1' }), onContent: undefined }
	const pm = new PollManager(fake)
	const poll = await pm.createPoll(PEER, 'Q?', ['a', 'b'])
	const secretBefore = pm.getPoll('P1').secret[0]
	poll.secret[0] = secretBefore ^ 0xff
	poll.options.push('c')
	poll.voters.push('628999@s.whatsapp.net')
	const stored = pm.getPoll('P1')
	assert.equal(stored.secret[0], secretBefore, 'mutating the returned secret does not rewrite the stored poll')
	assert.deepEqual(stored.options, ['a', 'b'])
	assert.deepEqual(stored.voters, [])

	const nullFake = { send: async () => null, onContent: undefined }
	const nullPm = new PollManager(nullFake)
	await assert.rejects(
		nullPm.createPoll(PEER, 'Q?', ['a', 'b']),
		(err) => err instanceof KernelError && err.code === 'messages/invalid-poll' && /already sent/.test(err.message),
		'a null send result is a structured post-send failure naming the departed frame'
	)

	const numericFake = { send: async () => ({ id: 42 }), onContent: undefined }
	const numericPm = new PollManager(numericFake)
	await assert.rejects(numericPm.createPoll(PEER, 'Q?', ['a', 'b']), hasCode('messages/invalid-poll'), 'a numeric send id stores no orphan poll')
	assert.equal(numericPm.getPoll('42'), undefined)
})

// ---- HB-795 addendum 36 (641): canonical poll identity ----

test('HB-795 addendum 36 fix320-poll-canonical-identity: ghost-spelled poll identity canonicalises so wire votes count', async () => {
	const driveVote = (pm, fake, pollId, chatSpelling, secret) => {
		const enc = pm.encryptVote([sha256HexOf('a')], pollId, PEER, '123@s.whatsapp.net', secret)
		fake.onContent({
			message: { from: PEER, chatId: chatSpelling, id: 'V1', fromMe: false, content: { text: '' }, timestamp: 1 },
			parsed: { content: { pollVote: { pollKey: { chat: chatSpelling, id: pollId }, encPayload: enc.encPayload, encIv: enc.encIv } } }
		})
	}

	const fake = { send: async () => ({ id: 'P2' }), onContent: undefined }
	const pm = new PollManager(fake)
	const poll = await pm.createPoll('00123@s.whatsapp.net', 'Q?', ['a', 'b'], { creatorJid: '00123@s.whatsapp.net' })
	assert.equal(poll.chatId, '123@s.whatsapp.net', 'the stored chat id is canonical')
	assert.equal(poll.creatorJid, '123@s.whatsapp.net', 'the stored creator is canonical')
	driveVote(pm, fake, 'P2', '123@s.whatsapp.net', poll.secret)
	assert.equal(pm.getResults('P2').totalVoters, 1, 'a canonical wire vote counts')
	assert.equal(pm.failedVoteCount, 0)

	// A device-spelled wire key chat names the same poll chat.
	const fake2 = { send: async () => ({ id: 'P3' }), onContent: undefined }
	const pm2 = new PollManager(fake2)
	const poll2 = await pm2.createPoll('123@s.whatsapp.net', 'Q?', ['a', 'b'], { creatorJid: '123@s.whatsapp.net' })
	driveVote(pm2, fake2, 'P3', '123:5@s.whatsapp.net', poll2.secret)
	assert.equal(pm2.getResults('P3').totalVoters, 1, 'a device-spelled wire vote counts')

	// registerPoll canonicalises the same identity fields.
	const regFake = { send: async () => ({ id: 'PX' }), onContent: undefined }
	const regPm = new PollManager(regFake)
	const registered = regPm.registerPoll({ id: 'P9', chatId: '00123:7@s.whatsapp.net', name: 'Q?', options: ['a', 'b'], secret: new Uint8Array(32).fill(3), creatorJid: '00123@s.whatsapp.net' })
	assert.equal(registered.chatId, '123@s.whatsapp.net')
	assert.equal(registered.creatorJid, '123@s.whatsapp.net')
})

// ---- HB-676 addendum 93 (638): postStatus sendNode adoption ----

test('HB-676 addendum 93 fix320-poststatus-sendnode-adopt: postStatus awaits the sendNode handoff and wraps its failure', async () => {
	const before = unhandledCount
	const rejecting = new ChannelStatusService({ sendNode: async () => { throw new Error('boom') } }, async (jid) => ({ id: jid, viewerRole: 'OWNER' }))
	await assert.rejects(rejecting.postTextStatus('123@newsletter', 'hello'), hasCode('newsletter-status/send-failed'))
	await tick()
	assert.equal(unhandledCount, before, 'no orphan rejection escapes')

	const throwing = new ChannelStatusService({ sendNode: () => { throw new Error('boom') } }, async (jid) => ({ id: jid, viewerRole: 'OWNER' }))
	await assert.rejects(throwing.postTextStatus('123@newsletter', 'hello'), hasCode('newsletter-status/send-failed'), 'a synchronous throw is structured too')

	const healthy = new ChannelStatusService({ sendNode: () => {} }, async (jid) => ({ id: jid, viewerRole: 'OWNER' }))
	const result = await healthy.postTextStatus('123@newsletter', 'hello')
	assert.equal(result.jid, '123@newsletter')
})

// ---- HB-858 addendum 6 (642): newsletter status JID binding ----

test('HB-858 addendum 6 fix320-newsletter-status-jid-binding: ghost newsletter targets are refused before any stanza', async () => {
	const frames = []
	const sender = makeNewsletterStatusSender({ sendNode: (n) => { frames.push(n) }, // fix2018: void ack; push() number is a refused primitive ack
		query: async () => { throw new Error('unused') } })
	await assert.rejects(sender.publishChannelStatus({ jid: 'abc@newsletter', id: 'S1', content: { text: 'hello' } }), hasCode('newsletter-status/invalid-jid'))
	await assert.rejects(sender.publishChannelStatus({ jid: '00123@newsletter', id: 'S2', content: { text: 'hello' } }), hasCode('newsletter-status/invalid-jid'))
	await assert.rejects(sender.sendStatus({ jid: 'abc@newsletter', content: { text: 'hello' } }), hasCode('newsletter-status/invalid-jid'))
	assert.equal(frames.length, 0, 'no ghost stanza left')
	assert.throws(() => buildNewsletterStatusNode({ jid: 'abc@newsletter', content: { text: 'hello' } }), hasCode('newsletter-status/invalid-jid'))

	await sender.publishChannelStatus({ jid: '123@newsletter', id: 'S3', content: { text: 'hello' } })
	assert.equal(frames.length, 1)
	assert.equal(frames[0].attrs.to, '123@newsletter')
})

// ---- HB-858 addendum 5 (639): relay-extras JID binding ----

test('HB-858 addendum 5 fix320-relay-reqjid-binding: relay targets bind to digit chat addresses and sticker keys compare canonical', async () => {
	const seen = []
	const protoSender = async (jid) => {
		seen.push(jid)
	}
	await assert.rejects(sendViewOnceText(protoSender, 'abc@evil.example', 'hi'), hasCode('service/invalid-request'))
	await assert.rejects(sendViewOnceText(protoSender, `${'9'.repeat(100000)}@s.whatsapp.net`, 'hi'), hasCode('service/invalid-request'))
	assert.equal(seen.length, 0, 'no ghost target reached the proto sender')
	await sendViewOnceText(protoSender, PEER, 'hi')
	assert.deepEqual(seen, [PEER])

	const builderSender = { send: async () => {} }
	await sendStickerReaction(builderSender, '123@s.whatsapp.net', { chat: '00123@s.whatsapp.net', id: 'S1' }, '👍')
	await sendStickerReaction(builderSender, '123:5@s.whatsapp.net', { chat: '123@s.whatsapp.net', id: 'S1' }, '👍')
	await assert.rejects(
		sendStickerReaction(builderSender, '123@s.whatsapp.net', { chat: '124@s.whatsapp.net', id: 'S1' }, '👍'),
		hasCode('content/sticker-reaction-key-chat-mismatch'),
		'a genuinely different key chat still mismatches'
	)

	await assert.rejects(
		sendLocationButtonCard(builderSender, 'abc@evil.example', { latitude: 1, longitude: 2, bodyText: 'x', buttonId: 'b1' }),
		hasCode('service/invalid-request')
	)
})

// ---- HB-676 addendum 94 (648): relay sender failure wrapping ----

test('HB-676 addendum 94 fix320-relay-sender-wrap: relay sender failures are structured, KernelErrors preserved', async () => {
	await assert.rejects(sendViewOnceText(async () => { throw new Error('boom') }, PEER, 'hi'), hasCode('service/sender-failed'))
	await assert.rejects(
		sendViewOnceText(async () => { throw new KernelError('transport/down', 'down') }, PEER, 'hi'),
		hasCode('transport/down'),
		'a structured port failure keeps its code'
	)
	await assert.rejects(
		sendStickerReaction({ send: async () => { throw new Error('boom') } }, PEER, { chat: PEER, id: 'S1' }, '👍'),
		hasCode('service/sender-failed')
	)
	await assert.rejects(
		sendLocationButtonCard({ send: async () => { throw new Error('boom') } }, PEER, { latitude: 1, longitude: 2, bodyText: 'x', buttonId: 'b1' }),
		hasCode('service/sender-failed'),
		'the location send failure is structured'
	)

	let calls = 0
	const partialSender = {
		send: async () => {
			calls += 1
			if (calls === 2) {
				throw new Error('boom')
			}

			return { id: 'LOC1' }
		}
	}
	await assert.rejects(
		sendLocationButtonCard(partialSender, PEER, { latitude: 1, longitude: 2, bodyText: 'x', buttonId: 'b1' }),
		(err) => err instanceof KernelError && err.code === 'content/location-card-partial' && err.context?.cause === 'service/sender-failed',
		'the card failure keeps the partial-delivery verdict with the structured cause'
	)
})

// ---- HB-795 addendum 35 (640): canonical scheduled registry keys ----

test('HB-795 addendum 35 fix320-scheduled-canonical-key: one registry cap per chat across spellings', () => {
	const reg = new ScheduledMessageRegistry()
	const key = generateRevealKey()
	const now = 1700000000
	const addN = (chatId, prefix, n) => {
		let ok = 0
		let lastCode
		for (let i = 0; i < n; i++) {
			try {
				reg.add({ chatId, content: { text: 'x' }, sendAtSeconds: now + 3600, nowSeconds: now, id: `${prefix}${i}` }, key)
				ok += 1
			} catch (err) {
				lastCode = err instanceof KernelError ? err.code : `NONE:${err?.message}`
			}
		}

		return { ok, lastCode }
	}

	assert.deepEqual(addN('123@s.whatsapp.net', 'a', 31), { ok: 30, lastCode: 'scheduled/chat-cap-exceeded' })
	assert.deepEqual(addN('00123@s.whatsapp.net', 'b', 1), { ok: 0, lastCode: 'scheduled/chat-cap-exceeded' }, 'the leading-zero spelling shares the cap')
	assert.deepEqual(addN('123:5@s.whatsapp.net', 'c', 1), { ok: 0, lastCode: 'scheduled/chat-cap-exceeded' }, 'the device spelling shares the cap')
	assert.equal(reg.count('00123@s.whatsapp.net'), 30)
	assert.equal(reg.count('123:5@s.whatsapp.net'), 30)
	assert.equal(reg.dueEntries(now + 3600).length, 30)

	const entry = reg.list('00123@s.whatsapp.net')[0]
	assert.equal(entry.chatId, '123@s.whatsapp.net', 'entries carry the canonical chat id')
	assert.equal(entry.envelope.chatId, '123@s.whatsapp.net', 'envelopes carry the canonical chat id')

	assert.equal(reg.cancel(buildUnscheduleProtocolMessage({ chatId: '00123@s.whatsapp.net', scheduledId: 'a0' })), true, 'a ghost-spelled cancel removes the canonical entry')
	assert.equal(reg.count('123@s.whatsapp.net'), 29)
})

// ---- HB-698 addendum 34 (643): MediaService dispose guard ----

const mediaHarness = (over = {}) => {
	const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })
	const connResult = node('iq', { type: 'result' }, [node('media_conn', { auth: 'auth-token', ttl: '3600' }, [node('host', { hostname: 'good.example.test' })])])
	let queries = 0
	let fetches = 0
	let queryGate
	const port = {
		sendNode() {},
		async query() {
			queries += 1
			if (over.gateQuery === true && queries === 1) {
				await new Promise((resolve) => {
					queryGate = resolve
				})
			}

			return connResult
		},
		onNode: () => () => {},
		creds: () => ({ me: { id: SELF } })
	}
	const body = new TextEncoder().encode(JSON.stringify({ direct_path: '/mms/image/abc', url: 'https://good.example.test/mms/image/abc' }))
	const media = new MediaService(port, undefined, {
		fetch: async () => {
			fetches += 1
			return { ok: true, status: 200, arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength) }
		}
	})
	return { media, stats: () => ({ queries, fetches }), releaseQuery: () => queryGate?.() }
}

test('HB-698 addendum 34 fix320-media-dispose-guard: post-dispose media calls refuse and the cache stays empty', async () => {
	const h = mediaHarness()
	await h.media.uploadMedia(new TextEncoder().encode('hello'), { mediaType: 'image' })
	assert.deepEqual(h.stats(), { queries: 1, fetches: 1 })

	h.media.dispose()
	await assert.rejects(h.media.uploadMedia(new TextEncoder().encode('hello'), { mediaType: 'image' }), hasCode('service/disposed'))
	await assert.rejects(h.media.refreshMediaConn(false), hasCode('service/disposed'))
	await assert.rejects(
		h.media.downloadMedia({ mediaType: 'image', directPath: '/mms/image/abc', mediaKey: new Uint8Array(32) }),
		hasCode('service/disposed')
	)
	assert.deepEqual(h.stats(), { queries: 1, fetches: 1 }, 'no query or fetch ran after dispose')

	// A restart revives the service under a fresh generation.
	h.media.start()
	await h.media.uploadMedia(new TextEncoder().encode('hello'), { mediaType: 'image' })
	assert.equal(h.stats().queries, 2, 'the restarted service queries again instead of trusting a resurrected cache')
})

test('HB-698 addendum 34 fix320-media-dispose-guard: a dispose during the media_conn query stops the refresh and writes no cache', async () => {
	const h = mediaHarness({ gateQuery: true })
	const pending = h.media.refreshMediaConn(false)
	await tick(20)
	h.media.dispose()
	h.releaseQuery()
	await assert.rejects(pending, hasCode('service/disposed'))
	h.media.start()
	const conn = await h.media.refreshMediaConn(false)
	assert.equal(conn.auth, 'auth-token')
	assert.equal(h.stats().queries, 2, 'the stale refresh cached nothing, so the restarted service queried again')
})

// ---- HB-878 addendum 19 (644): encoder locator agreement ----

test('HB-878 addendum 19 fix320-encoder-locator-agreement: the encoder refuses a url/directPath pair naming different blobs', () => {
	const sha = new Uint8Array(32).fill(1)
	const mk = new Uint8Array(32).fill(2)
	assert.throws(
		() => buildMessageProto({ image: { url: 'https://mmg.whatsapp.net/v/aaa', directPath: '/v/bbb', mimetype: 'image/jpeg', fileSha256: sha, mediaKey: mk } }),
		hasCode('content/invalid-locator')
	)
	const agreeing = buildMessageProto({ image: { url: 'https://mmg.whatsapp.net/v/aaa?token=x', directPath: '/v/aaa', mimetype: 'image/jpeg', fileSha256: sha, mediaKey: mk } })
	assert.ok(agreeing.length > 0, 'an agreeing pair (query string aside) encodes')
	const urlOnly = buildMessageProto({ image: { url: 'https://mmg.whatsapp.net/v/aaa', mimetype: 'image/jpeg', fileSha256: sha, mediaKey: mk } })
	assert.ok(urlOnly.length > 0, 'a url-only locator still encodes')
})

// ---- HB-858 addendum 7 (645): send-queue target binding + canonical pacing ----

test('HB-858 addendum 7 fix320-sendqueue-target-binding: ghost targets refuse before pacing and per-chat gaps key canonical', async () => {
	let t = 0
	const calls = []
	const port = async (chatId) => {
		calls.push({ chatId, t })
		return 'ok'
	}
	const q = new SendQueue(port, { maxPerMinute: 1, now: () => t, sleep: async (ms) => { t += ms } })
	await assert.rejects(q.send('abc', { text: 'x' }), hasCode('runtime/send-queue-invalid-entry'))
	await q.send(PEER, { text: 'y' })
	assert.deepEqual(calls, [{ chatId: PEER, t: 0 }], 'the ghost entry burned no per-minute window')
	q.dispose()

	let t2 = 0
	const calls2 = []
	const port2 = async (chatId) => {
		calls2.push({ chatId, t: t2 })
		return 'ok'
	}
	const q2 = new SendQueue(port2, { perChatDelayMs: 5000, now: () => t2, sleep: async (ms) => { t2 += ms } })
	await q2.send(PEER, { text: 'a' })
	await q2.send(PEER_DEV, { text: 'b' })
	await q2.send('00628222@s.whatsapp.net', { text: 'c' })
	assert.deepEqual(
		calls2.map((c) => c.t),
		[0, 5000, 10000],
		'bare, device and leading-zero spellings share one per-chat gap'
	)
	q2.dispose()
})

// ---- HB-858 addendum 8 (646): status author digit binding ----

test('HB-858 addendum 8 fix320-status-author-binding: ghost status authors are refused', () => {
	assert.throws(() => buildStatusViewReceiptNode({ id: '1', author: 'abc@s.whatsapp.net' }), hasCode('status-interactions/invalid-address'))
	assert.throws(
		() => buildStatusReactionPlan({ id: '1', author: 'abc@s.whatsapp.net', own: SELF }),
		hasCode('status-interactions/invalid-address')
	)
	assert.throws(
		() => buildStatusReactionPlan({ id: '1', author: PEER, own: 'abc@s.whatsapp.net' }),
		hasCode('status-interactions/invalid-address')
	)
	const node = buildStatusViewReceiptNode({ id: '1', author: PEER })
	assert.equal(node.attrs.participant, PEER)
	const plan = buildStatusReactionPlan({ id: '1', author: PEER, own: SELF })
	assert.deepEqual(plan.statusJidList, [PEER, SELF])
})

// ---- HB-676 addendum 95 (647): viewStatus sendNode adoption ----

test('HB-676 addendum 95 fix320-viewstatus-sendnode-adopt: viewStatus awaits the pinned sendNode and wraps its failure', async () => {
	const before = unhandledCount
	const rejecting = makeUserStatusInteractor({ sendNode: async () => { throw new Error('boom') } })
	await assert.rejects(rejecting.viewStatus({ id: '1', author: PEER }), hasCode('status-interactions/send-failed'))
	await tick()
	assert.equal(unhandledCount, before, 'no orphan rejection escapes')

	const throwing = makeUserStatusInteractor({ sendNode: () => { throw new Error('boom') } })
	await assert.rejects(throwing.viewStatus({ id: '1', author: PEER }), hasCode('status-interactions/send-failed'))

	// The pinned sendNode is the one read at construction: a
	// getter flipping afterwards cannot split the handoff.
	let reads = 0
	const flipped = []
	const flippingPort = {
		get sendNode() {
			reads += 1
			return reads === 1 ? (node) => { flipped.push(node) } : () => { throw new Error('flipped') } // fix2016: void ack; push() number is a refused primitive ack
		}
	}
	const interactor = makeUserStatusInteractor(flippingPort)
	const node = await interactor.viewStatus({ id: '1', author: PEER })
	assert.equal(flipped.length, 1)
	assert.equal(node.attrs.participant, PEER)

	const healthy = makeUserStatusInteractor({ sendNode: () => {} })
	const sent = await healthy.viewStatus({ id: '1', author: PEER })
	assert.equal(sent.attrs.to, 'status@broadcast')
})

// ---- HB-1004 addendum 173 (649): photo upload copy + guarded sticker list ----

const webpBytes = () => new Uint8Array(Buffer.from('524946461c000000574542505650384c0f0000002f09c002000000000000000000000000', 'hex'))
const PHOTO_KEY = { chat: PEER, id: 'MSG1' }
// HB-1018 addendum 86 + HB-957 addendum 3 fixture
// amendment: the descriptor carries the media key and
// the fileLength/canvas facts (10x12) the uploaded
// bytes prove.
const photoDescriptor = (bytes) => ({
	url: 'https://mmg.whatsapp.net/sticker.webp',
	mimetype: 'image/webp',
	fileSha256: new Uint8Array(createHash('sha256').update(bytes).digest()),
	mediaKey: new Uint8Array(32).fill(7),
	fileLength: bytes.length,
	width: 10,
	height: 12
})

test('HB-1004 addendum 173 fix320-photo-upload-copy: the upload port receives a copy and the sticker list reads guarded', async () => {
	const mutating = new PhotoReactions({
		upload: async (bytes) => {
			const answer = photoDescriptor(bytes)
			bytes[0] ^= 0xff
			return answer
		},
		send: async () => {}
	})
	assert.equal(await mutating.sendStickerReaction(PHOTO_KEY, [webpBytes()]), 1, 'a port mutating its copy cannot falsify the hash verification')

	const healthy = new PhotoReactions({
		upload: async (bytes) => photoDescriptor(bytes),
		send: async () => {}
	})
	const proxyList = new Proxy([webpBytes()], {
		get(target, prop) {
			if (prop === 'length') {
				throw new Error('proxy boom')
			}

			return target[prop]
		}
	})
	await assert.rejects(healthy.sendStickerReaction(PHOTO_KEY, proxyList), hasCode('runtime/photo-reaction-invalid-input'))

	const iteratingProxy = new Proxy([webpBytes()], {
		get(target, prop) {
			if (prop === Symbol.iterator) {
				return () => {
					throw new Error('iterator boom')
				}
			}

			return target[prop]
		}
	})
	await assert.rejects(healthy.sendStickerReaction(PHOTO_KEY, iteratingProxy), hasCode('runtime/photo-reaction-invalid-input'))
})

// ---- HB-996 addendum 1 (650): dispose-owned pacing sleep ----

test('HB-996 addendum 1 fix320-photo-sleep-dispose-race: dispose settles a pacing sleep at once', async () => {
	const reactions = new PhotoReactions({
		upload: async (bytes) => photoDescriptor(bytes),
		send: async () => {}
	})
	let settledAt = -1
	const started = Date.now()
	const pending = reactions.sendStickerReaction(PHOTO_KEY, [webpBytes(), webpBytes()], { delayMs: 800, count: 2 }).then(
		() => {
			settledAt = Date.now() - started
			return 'resolved'
		},
		(err) => {
			settledAt = Date.now() - started
			return err instanceof KernelError ? err.code : `NONE:${err?.message}`
		}
	)
	await tick(150)
	reactions.dispose()
	const outcome = await pending
	assert.equal(outcome, 'runtime/photo-reaction-disposed')
	assert.ok(settledAt >= 0 && settledAt < 600, `the sleep settled on dispose (${settledAt} ms), not after the 800 ms delay`)

	// An injected sleep is raced the same way.
	let injectedSettled = false
	const injected = new PhotoReactions({
		upload: async (bytes) => photoDescriptor(bytes),
		send: async () => {},
		sleep: () => new Promise((resolve) => setTimeout(resolve, 800))
	})
	const pendingInjected = injected.sendStickerReaction(PHOTO_KEY, [webpBytes(), webpBytes()], { delayMs: 800, count: 2 }).then(
		() => {
			injectedSettled = true
		},
		() => {
			injectedSettled = true
		}
	)
	await tick(150)
	injected.dispose()
	await tick(200)
	assert.equal(injectedSettled, true, 'the injected sleep race settles the caller on dispose')
	await pendingInjected
})
