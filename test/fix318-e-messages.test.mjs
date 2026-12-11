// fix318-e-messages.test.mjs — HB-982 add. 1, HB-982 add. 2,
// HB-1018 add. 18 regression tests.
//
// HB-982 add. 1: emitReceiptUpdate looped a receipt stanza's
// <participants> entries and emitMediaRetryUpdate copied every
// <rmr> attribute with no count cap; both now stop at 1024,
// mirroring the participant bound on the other stanza surfaces.
//
// HB-982 add. 2: inbound repeated proto collections had no
// semantic cap — poll options / rich sub-messages / poll-result
// votes parsed 1000 entries while the encoder refuses past 64,
// and mentions were unbounded. The parser now refuses the
// first three past 64 and drops mentions past 256 (the
// group-member bound; 1024 would be unreachable behind the
// proto field-count bound).
//
// HB-1018 add. 18: ghost mentions (' ', '', 'a b') and a blank
// poll name/option passed the parser verbatim although the
// encoder refuses them; mentions are now dropped at parse and
// a blank poll name/option is a structured refusal.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { ProtoWriter } from '../dist/esm/kernel/session/proto.js'
import { parseMessageProto } from '../dist/esm/services/message-proto.js'
import { MessagesService } from '../dist/esm/services/messages.js'

const GROUP = '120363000@g.us'
const settle = () => new Promise((resolve) => setTimeout(resolve, 40))

const makeService = () => {
	const bus = new TypedBus()
	const receiptUpdates = []
	const mediaUpdates = []
	bus.on('message-receipt.update', (p) => receiptUpdates.push(p))
	bus.on('messages.media-update', (p) => mediaUpdates.push(p))
	const handlers = new Map()
	const port = {
		signal: {
			encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([1]) }),
			encryptForGroup: async () => new Uint8Array([1]),
			createGroupSession: async () => ({ distributionMessage: new Uint8Array([1]), keyId: 7 }),
			processPeerBundle: async () => {},
			decryptFromPeer: async () => new Uint8Array([1]),
			decryptFromGroup: async () => new Uint8Array([1]),
			processGroupDistribution: async () => {},
			resetPeer: async () => {},
			ownPreKeyBundle: async () => ({}),
			identityKeyPair: async () => ({}),
			registrationId: async () => 1,
			peerSessionInfo: async () => undefined
		},
		identity: { pnFor: () => undefined, lidFor: () => undefined, linkAltClaim: () => false },
		sendNode: () => {},
		onNode: (tag, handler) => {
			if (!handlers.has(tag)) {
				handlers.set(tag, new Set())
			}
			handlers.get(tag).add(handler)
			return () => handlers.get(tag).delete(handler)
		},
		creds: () => ({ me: { id: '628111@s.whatsapp.net' } })
	}
	const svc = new MessagesService(port, bus, { sleep: async () => {}, now: () => 1700000000000 })
	svc.start()
	const inject = (node) => {
		for (const handler of [...(handlers.get(node.tag) ?? [])]) {
			handler(node)
		}
	}
	return { svc, receiptUpdates, mediaUpdates, inject }
}

// ---- HB-982 add. 1: receipt participants + rmr attribute caps ---------------

test('HB-982 add. 1: 5000 receipt participants announce at most 1024 receipts', async () => {
	const h = makeService()
	try {
		const entries = Array.from({ length: 5000 }, (_, i) => ({
			tag: 'participant',
			attrs: { key: `628${100000 + i}@s.whatsapp.net`, message_id: `M${i}` },
			content: []
		}))
		h.inject({ tag: 'receipt', attrs: { from: GROUP, id: 'R1', type: 'read' }, content: [{ tag: 'participants', attrs: {}, content: entries }] })
		await settle()
		assert.equal(h.receiptUpdates.length, 1)
		assert.equal(h.receiptUpdates[0].receipts.length, 1024)
		assert.equal(h.receiptUpdates[0].receipts[0].messageId, 'M0')
	} finally {
		h.svc.dispose()
	}
})

test('HB-982 add. 1: a normal 2-participant receipt still announces both', async () => {
	const h = makeService()
	try {
		const entries = [0, 1].map((i) => ({
			tag: 'participant',
			attrs: { key: `628${100000 + i}@s.whatsapp.net`, message_id: `M${i}` },
			content: []
		}))
		h.inject({ tag: 'receipt', attrs: { from: GROUP, id: 'R2', type: 'read' }, content: [{ tag: 'participants', attrs: {}, content: entries }] })
		await settle()
		assert.equal(h.receiptUpdates[0].receipts.length, 2)
	} finally {
		h.svc.dispose()
	}
})

test('HB-982 add. 1: 5000 rmr attributes copy at most 1024 into the media update', async () => {
	const h = makeService()
	try {
		const attrs = {}
		for (let i = 0; i < 5000; i += 1) {
			attrs[`k${i}`] = `v${i}`
		}
		h.inject({
			tag: 'receipt',
			attrs: { from: GROUP, id: 'R3', type: 'mediaretry' },
			content: [{ tag: 'rmr', attrs, content: [] }]
		})
		await settle()
		assert.equal(h.mediaUpdates.length, 1)
		const update = h.mediaUpdates[0].updates[0]
		// id + chatId plus the capped attribute copy.
		assert.equal(Object.keys(update).length, 1026)
		assert.equal(update.k0, 'v0')
		assert.equal(update.k4999, undefined)
	} finally {
		h.svc.dispose()
	}
})

// ---- proto crafting helpers -------------------------------------------------

const mentionsMessage = (mentions) => {
	const context = new ProtoWriter()
	for (const mention of mentions) {
		context.stringField(15, mention)
	}
	const inner = new ProtoWriter().stringField(1, 'halo').bytesField(17, context.finish())
	return new ProtoWriter().bytesField(6, inner.finish()).finish()
}

const pollMessage = (name, options) => {
	const inner = new ProtoWriter().stringField(2, name)
	for (const option of options) {
		inner.bytesField(3, new ProtoWriter().stringField(1, option).finish())
	}
	return new ProtoWriter().bytesField(64, inner.finish()).finish()
}

const richMessage = (count) => {
	const inner = new ProtoWriter()
	for (let i = 0; i < count; i += 1) {
		inner.bytesField(2, new ProtoWriter().stringField(3, `text-${i}`).finish())
	}
	return new ProtoWriter().bytesField(97, inner.finish()).finish()
}

const pollResultMessage = (count) => {
	const inner = new ProtoWriter().stringField(1, 'Makan apa?')
	for (let i = 0; i < count; i += 1) {
		inner.bytesField(2, new ProtoWriter().stringField(1, `opt-${i}`).varintField(2, 1).finish())
	}
	return new ProtoWriter().bytesField(88, inner.finish()).finish()
}

const codeOf = (fn) => {
	try {
		fn()
	} catch (err) {
		return err.code
	}
	return undefined
}

// ---- HB-982 add. 2: inbound repeated proto caps -----------------------------

test('HB-982 add. 2: a parsed poll past 64 options is refused, 64 still parses', () => {
	const at65 = Array.from({ length: 65 }, (_, i) => `opt-${i}`)
	assert.equal(codeOf(() => parseMessageProto(pollMessage('P?', at65))), 'content/invalid-poll-options')
	const parsed = parseMessageProto(pollMessage('P?', at65.slice(0, 64)))
	assert.equal(parsed.content.pollCreation.options.length, 64)
})

test('HB-982 add. 2: a parsed rich response past 64 sub-messages is refused, 64 still parses', () => {
	assert.equal(codeOf(() => parseMessageProto(richMessage(65))), 'content/invalid-rich')
	const parsed = parseMessageProto(richMessage(64))
	assert.equal(parsed.content.aiRichResponse.additionalTexts.length, 63)
})

test('HB-982 add. 2: parsed mentions stop at 256', () => {
	const mentions = Array.from({ length: 1000 }, (_, i) => `628${100000 + i}@s.whatsapp.net`)
	const parsed = parseMessageProto(mentionsMessage(mentions))
	assert.equal(parsed.content.extendedText.mentions.length, 256)
})

test('HB-982 add. 2: a parsed poll result past 64 votes is refused, 64 still parses', () => {
	assert.equal(codeOf(() => parseMessageProto(pollResultMessage(65))), 'content/invalid-poll-result')
	const parsed = parseMessageProto(pollResultMessage(64))
	assert.equal(parsed.content.pollResult.votes.length, 64)
})

// ---- HB-1018 add. 18: ghost mentions + blank poll name/options --------------

test('HB-1018 add. 18: ghost mentions are dropped at parse, real ones survive', () => {
	const parsed = parseMessageProto(mentionsMessage([' ', '', 'a b', '628333@s.whatsapp.net']))
	assert.deepEqual(parsed.content.extendedText.mentions, ['628333@s.whatsapp.net'])
})

test('HB-1018 add. 18: a blank parsed poll name is refused', () => {
	assert.equal(codeOf(() => parseMessageProto(pollMessage(' ', ['Nasi']))), 'content/invalid-string')
	assert.equal(codeOf(() => parseMessageProto(pollMessage('', ['Nasi']))), 'content/invalid-string')
})

test('HB-1018 add. 18: a blank parsed poll option is refused, a normal poll still parses', () => {
	assert.equal(codeOf(() => parseMessageProto(pollMessage('P?', ['Nasi', ' ']))), 'content/invalid-poll-options')
	assert.equal(codeOf(() => parseMessageProto(pollMessage('P?', ['']))), 'content/invalid-poll-options')
	const parsed = parseMessageProto(pollMessage('Makan apa?', ['Nasi', 'Mie']))
	assert.deepEqual(parsed.content.pollCreation, { name: 'Makan apa?', options: ['Nasi', 'Mie'] })
})
