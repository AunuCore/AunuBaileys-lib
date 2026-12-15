// fix320-g39.test.mjs — batch 3.0.20 group G39 (run-2743, focus 1
// messages-send) regressions: a server error ack for a committed
// outbound message surfacing as event + dead letter instead of
// being dropped silently (HB-1043), the retry resend replaying
// the persisted allowLidWhenPnUnknown / legacyInteractive /
// mentionFormat envelope decisions (HB-533 addendum 2), the
// target-bound key check walking through forward wrappers
// (HB-914 addendum 4), and the send queue's chatId length cap
// (HB-982 addendum 93). Fully offline against fake ports.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { KernelError } from '../dist/esm/kernel/errors.js'
import { parseMessageProto } from '../dist/esm/services/message-proto.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'
import { SendQueue } from '../dist/esm/services/send-queue.js'

const PEER = '628222@s.whatsapp.net'
const OTHER = '628999@s.whatsapp.net'
const LID = '123456789012345@lid'
const ME = '628111@s.whatsapp.net'
const GROUP = '120363001@g.us'

const tick = (ms = 40) => new Promise((resolve) => setTimeout(resolve, ms))
const hasCode = (code) => (err) => err instanceof KernelError && err.code === code

const makeHarness = (over = {}) => {
	const bus = new TypedBus()
	const events = []
	for (const name of [
		'messages.dead-letter',
		'messages.send-rejected',
		'messages.retry-not-found',
		'messages.commit-failed-after-send'
	]) {
		bus.on(name, (payload) => events.push({ name, payload }))
	}

	const sent = []
	const handlers = new Map()
	const identity = over.identity ?? new IdentityMap()
	const signal = {
		encryptForPeer: async (_peerId, protoBytes) => ({ kind: 'msg', body: new Uint8Array(protoBytes) }),
		encryptForGroup: async (_group, protoBytes) => ({ kind: 'skmsg', body: new Uint8Array(protoBytes) }),
		createGroupSession: async () => ({ distributionMessage: new Uint8Array([1]), keyId: 1 }),
		processPeerBundle: async () => {},
		decryptFromPeer: async () => new Uint8Array([0x0a, 0]),
		decryptFromGroup: async () => new Uint8Array([0x0a, 0]),
		resetPeer: async () => {},
		processGroupDistribution: async () => {},
		ownPreKeyBundle: async () => ({}),
		identityKeyPair: async () => ({}),
		registrationId: async () => 1
	}
	const port = {
		signal,
		identity,
		sendNode: (node) => sent.push(node),
		sendNodeTracked: async (node) => {
			sent.push(node)
		},
		creds: () => ({ me: { id: ME } }),
		onNode: (tag, handler) => {
			if (!handlers.has(tag)) {
				handlers.set(tag, new Set())
			}

			handlers.get(tag).add(handler)
			return () => handlers.get(tag).delete(handler)
		}
	}
	const svc = new MessagesService(port, bus, { sleep: async () => {}, ...(over.store ? { store: over.store } : {}) })
	svc.start()
	return { svc, sent, events, handlers, bus, identity }
}

const encBody = (stanza) => (stanza.content ?? []).find((child) => child.tag === 'enc')?.content
const protoOf = (stanza) => parseMessageProto(encBody(stanza))
const protoKind = (stanza) => Object.keys(protoOf(stanza).content)[0]

const fire = async (h, tag, node) => {
	for (const handler of [...(h.handlers.get(tag) ?? [])]) {
		handler(node)
	}

	await tick(60)
}

const ackError = (from, id, code = '463') => ({
	tag: 'ack',
	attrs: { class: 'message', id, from, t: '1700000000' },
	content: [{ tag: 'error', attrs: { code, text: 'unreachable' } }]
})

const retryReceipt = (from, id) => ({
	tag: 'receipt',
	attrs: { type: 'retry', from, id },
	content: [{ tag: 'retry', attrs: { count: '1' } }]
})

const rejectedEvents = (h) => h.events.filter((event) => event.name === 'messages.send-rejected')

// ---- HB-1043: server error ack surfaces -------------------------------------

test('HB-1043 fix320-ack-error-surfaced: an error ack for a committed outbound message emits send-rejected and dead-letters once', async () => {
	const h = makeHarness()
	assert.ok(h.handlers.has('ack'), 'the service subscribes to ack stanzas')
	await h.svc.send(PEER, { text: 'hello' }, { messageId: 'ACK1' })
	await fire(h, 'ack', ackError(PEER, 'ACK1'))
	const rejected = rejectedEvents(h)
	assert.equal(rejected.length, 1)
	assert.deepEqual(
		{ chatId: rejected[0].payload.chatId, id: rejected[0].payload.id, code: rejected[0].payload.code, stanzaCode: rejected[0].payload.stanzaCode },
		{ chatId: PEER, id: 'ACK1', code: 'messages/server-rejected', stanzaCode: '463' }
	)
	const dead = h.svc.deadLetters()
	assert.equal(dead.length, 1)
	assert.equal(dead[0].chatId, PEER)
	assert.equal(dead[0].errorCode, 'messages/server-rejected')
	assert.equal(dead[0].attempts, 1)
	assert.deepEqual(dead[0].content, { text: 'hello' })

	// A repeated ack for the same message records nothing twice.
	await fire(h, 'ack', ackError(PEER, 'ACK1'))
	assert.equal(rejectedEvents(h).length, 1)
	assert.equal(h.svc.deadLetters().length, 1)

	// The committed record stands as the host's resend source.
	const stored = await h.svc.messageStore.get(PEER, 'ACK1')
	assert.equal(stored?.fromMe, true)
	h.svc.dispose()
})

test('HB-1043 fix320-ack-error-surfaced: clean acks, foreign classes and unknown ids stay silent', async () => {
	const h = makeHarness()
	await h.svc.send(PEER, { text: 'hi' }, { messageId: 'ACK2' })
	// Clean ack (no error child): the ordinary server verdict.
	await fire(h, 'ack', { tag: 'ack', attrs: { class: 'message', id: 'ACK2', from: PEER }, content: [] })
	// Error ack of another class naming the same id.
	await fire(h, 'ack', {
		tag: 'ack',
		attrs: { class: 'receipt', id: 'ACK2', from: PEER },
		content: [{ tag: 'error', attrs: { code: '463' } }]
	})
	// Error ack for an id never committed here.
	await fire(h, 'ack', ackError(PEER, 'NOPE1'))
	// Error ack naming an inbound-only record.
	h.svc.messageStore.upsert(PEER, {
		id: 'IN1',
		chatId: PEER,
		from: PEER,
		fromMe: false,
		content: { text: 'inbound' },
		timestamp: 1700000000000
	})
	await fire(h, 'ack', ackError(PEER, 'IN1'))
	assert.equal(rejectedEvents(h).length, 0)
	assert.equal(h.svc.deadLetters().length, 0)
	h.svc.dispose()
})

test('HB-1043 fix320-ack-error-surfaced: an ack racing the outbound commit is consumed at the commit point', async () => {
	const inner = new MemoryMessageStore()
	let releaseUpsert
	const gate = new Promise((resolve) => {
		releaseUpsert = resolve
	})
	const store = {
		upsert: async (chatId, message) => {
			await gate
			inner.upsert(chatId, message)
		},
		get: (chatId, id) => inner.get(chatId, id),
		getInbound: (chatId, id) => inner.getInbound(chatId, id)
	}
	const h = makeHarness({ store })
	const sending = h.svc.send(PEER, { text: 'raced' }, { messageId: 'ACK3' })
	for (let waited = 0; h.sent.length === 0 && waited < 50; waited++) {
		await tick(10)
	}

	assert.equal(h.sent.length, 1, 'the frame flushed while the commit is still gated')
	await fire(h, 'ack', ackError(PEER, 'ACK3', '479'))
	releaseUpsert()
	const stored = await sending
	assert.equal(stored.id, 'ACK3', 'the send still resolves with the committed record')
	await tick()
	const rejected = rejectedEvents(h)
	assert.equal(rejected.length, 1)
	assert.equal(rejected[0].payload.stanzaCode, '479')
	assert.equal(h.svc.deadLetters().length, 1)
	assert.equal(h.svc.deadLetters()[0].errorCode, 'messages/server-rejected')
	h.svc.dispose()
})

// ---- HB-533 addendum 2: resend envelope --------------------------------------

test('HB-533 addendum 2 fix320-resend-envelope-complete: a buttons send to a LID under allowLidWhenPnUnknown resends', async () => {
	const h = makeHarness()
	const buttons = { buttons: { contentText: 'pick', buttons: [{ buttonId: 'b1', displayText: 'OK' }] } }
	await h.svc.send(LID, buttons, { messageId: 'ENV1', allowLidWhenPnUnknown: true })
	assert.equal(h.sent.length, 1)
	const stored = await h.svc.messageStore.get(LID, 'ENV1')
	assert.equal(stored?.allowLidWhenPnUnknown, true, 'the allowance is persisted on the committed record')
	await fire(h, 'receipt', retryReceipt(LID, 'ENV1'))
	assert.equal(h.sent.length, 2, 'the retry resend departs instead of hitting the address-held refusal')
	assert.equal(protoKind(h.sent[1]), protoKind(h.sent[0]))
	h.svc.dispose()
})

test('HB-533 addendum 2 fix320-resend-envelope-complete: legacyInteractive and mentionFormat keep survive the resend', async () => {
	const identity = new IdentityMap()
	identity.link('628333@s.whatsapp.net', LID)
	const h = makeHarness({ identity })
	const buttons = { buttons: { contentText: 'pick', buttons: [{ buttonId: 'b1', displayText: 'OK' }] } }
	await h.svc.send(PEER, buttons, { messageId: 'ENV2', legacyInteractive: true })
	const storedLegacy = await h.svc.messageStore.get(PEER, 'ENV2')
	assert.equal(storedLegacy?.legacyInteractive, true)
	await fire(h, 'receipt', retryReceipt(PEER, 'ENV2'))
	assert.equal(h.sent.length, 2)
	assert.equal(protoKind(h.sent[1]), protoKind(h.sent[0]), 'the resend keeps the legacy shape instead of converting it')

	const content = { extendedText: { text: 'hi @123456789012345', mentions: [LID] } }
	await h.svc.send(PEER, content, { messageId: 'ENV3', mentionFormat: 'keep' })
	const storedMention = await h.svc.messageStore.get(PEER, 'ENV3')
	assert.equal(storedMention?.mentionFormat, 'keep')
	const first = protoOf(h.sent[2]).content.extendedText
	await fire(h, 'receipt', retryReceipt(PEER, 'ENV3'))
	assert.equal(h.sent.length, 4)
	const resent = protoOf(h.sent[3]).content.extendedText
	assert.equal(resent.text, first.text, 'kept mentions are not reconciled to PN on the resend')
	assert.deepEqual(resent.mentions, first.mentions)
	h.svc.dispose()
})

test('HB-533 addendum 2 fix320-resend-envelope-complete: a record with a malformed persisted mention format is no record', async () => {
	const inner = new MemoryMessageStore()
	const store = {
		upsert: (chatId, message) => inner.upsert(chatId, message),
		get: (chatId, id) => {
			const found = inner.get(chatId, id)
			return found === undefined ? undefined : { ...found, mentionFormat: 'bogus' }
		},
		getInbound: (chatId, id) => inner.getInbound(chatId, id)
	}
	const h = makeHarness({ store })
	await h.svc.send(PEER, { text: 'guarded' }, { messageId: 'ENV4' })
	await fire(h, 'receipt', retryReceipt(PEER, 'ENV4'))
	assert.equal(h.sent.length, 1, 'no resend rides a malformed envelope field')
	const notFound = h.events.filter((event) => event.name === 'messages.retry-not-found')
	assert.equal(notFound.length, 1)
	assert.equal(notFound[0].payload.reason, 'not-in-store')
	h.svc.dispose()
})

// ---- HB-914 addendum 4: forward key binding ----------------------------------

test('HB-914 addendum 4 fix320-forward-key-binding: a forwarded delete naming another chat is refused like a direct one', async () => {
	const h = makeHarness()
	await assert.rejects(
		h.svc.send(PEER, { delete: { key: { chat: OTHER, id: 'X1' } } }, { messageId: 'FWD0' }),
		hasCode('messages/invalid-input'),
		'control: the direct delete is refused'
	)
	await assert.rejects(
		h.svc.send(PEER, { forward: { content: { delete: { key: { chat: OTHER, id: 'X1' } } } } }, { messageId: 'FWD1' }),
		hasCode('messages/invalid-input')
	)
	await assert.rejects(
		h.svc.send(
			PEER,
			{ forward: { content: { forward: { content: { delete: { key: { chat: OTHER, id: 'X1' } } } } } } },
			{ messageId: 'FWD2' }
		),
		hasCode('messages/invalid-input'),
		'nested forwards are walked too'
	)
	assert.equal(h.sent.length, 0, 'no frame left for a refused forward')
	h.svc.dispose()
})

test('HB-914 addendum 4 fix320-forward-key-binding: bound keys inside a forward still send, including the pollVote group binding', async () => {
	const h = makeHarness()
	await h.svc.send(PEER, { forward: { content: { delete: { key: { chat: PEER, id: 'X2' } } } } }, { messageId: 'FWD3' })
	assert.equal(h.sent.length, 1)
	assert.equal(protoKind(h.sent[0]), 'delete')
	assert.equal(protoOf(h.sent[0]).content.delete.key.chat, PEER)

	const vote = (participant) => ({
		forward: {
			content: {
				pollVote: {
					pollKey: { chat: GROUP, id: 'P1', participant },
					encPayload: new Uint8Array([1, 2, 3, 4]),
					encIv: new Uint8Array(12)
				}
			}
		}
	})
	await h.svc.send(PEER, vote(PEER), { messageId: 'FWD4' })
	assert.equal(h.sent.length, 2, 'a forwarded group pollVote bound to the target sends')
	await assert.rejects(h.svc.send(PEER, vote(OTHER), { messageId: 'FWD5' }), hasCode('messages/invalid-input'))
	assert.equal(h.sent.length, 2)
	h.svc.dispose()
})

// ---- HB-982 addendum 93: send-queue chatId cap -------------------------------

test('HB-982 addendum 93 fix320-sendqueue-chatid-cap: an overlong chatId is refused at the queue gate', async () => {
	const seen = []
	const queue = new SendQueue(async (chatId) => {
		seen.push(chatId.length)
	}, {})
	const huge = `${'6'.repeat(100000)}@s.whatsapp.net`
	await assert.rejects(queue.send(huge, { text: 'hi' }), hasCode('runtime/send-queue-invalid-entry'))
	// HB-858 addendum 14: the queue gate binds the target with
	// the send path's own digit binding (32-significant-digit
	// segment cap included) — a 256-character chatId whose user
	// part is a 241-digit ghost passes the length cap yet is no
	// recorded chat address, so the gate refuses it with the
	// same invalid-entry verdict instead of letting it send.
	const atCap = `${'6'.repeat(241)}@s.whatsapp.net`
	assert.equal(atCap.length, 256)
	await assert.rejects(queue.send(atCap, { text: 'hi' }), hasCode('runtime/send-queue-invalid-entry'))
	assert.deepEqual(seen, [], 'a ghost user part at the cap never reached the port')
	const maxSegment = `${'6'.repeat(32)}@s.whatsapp.net`
	await queue.send(maxSegment, { text: 'hi' })
	assert.deepEqual(seen, [47], 'a recorded address at the segment cap still sends')
	await assert.rejects(queue.send(`${'6'.repeat(33)}@s.whatsapp.net`, { text: 'hi' }), hasCode('runtime/send-queue-invalid-entry'))
	assert.deepEqual(seen, [47], 'a user part past the segment cap never reached the port')
	await assert.rejects(queue.send(`${atCap}6`, { text: 'hi' }), hasCode('runtime/send-queue-invalid-entry'))
	assert.deepEqual(seen, [47], 'nothing past the cap reached the port')
	queue.dispose()
})
