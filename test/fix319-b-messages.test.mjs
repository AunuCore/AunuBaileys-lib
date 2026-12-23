// fix319-b-messages.test.mjs — batch 3.0.19 area MESSAGES regression
// tests: HB-1018 add. 19/21/27, HB-1031, HB-1007 add. 4,
// HB-982 add. 3/4/5/13/14, HB-1034, HB-811 add. 2, HB-1004
// add. 58/63/64, HB-970 add. 1, HB-676 add. 32.

import assert from 'node:assert/strict'
import { createCipheriv } from 'node:crypto'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { ProtoWriter } from '../dist/esm/kernel/session/proto.js'
import { snapshotPlainValue } from '../dist/esm/services/content.js'
import { deriveMessageEditKey } from '../dist/esm/services/message-edit.js'
import { buildMessageProto, parseMessageProto } from '../dist/esm/services/message-proto.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'
import { ButtonBuilder, CarouselBuilder } from '../dist/esm/services/message-builder.js'
import {
	convertLegacyInteractive,
	prepareNativeFlowMessageForRelay,
	sendReviewAndPay,
	validateReviewAndPayParams
} from '../dist/esm/services/native-flow.js'
import {
	BroadcastRelay,
	buildLocationButtonCard,
	sendLocationButtonCard,
	sendStickerReaction,
	validateAudioNormalizeParams,
	validateBroadcastJidList
} from '../dist/esm/services/relay-extras.js'
import { decodeScheduledMessage, encodeScheduledMessage, generateRevealKey } from '../dist/esm/services/scheduled.js'
import { createSendQueue } from '../dist/esm/services/send-queue.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const GROUP = '120363000@g.us'
const PEER = '628222@s.whatsapp.net'
const SELF = '628111@s.whatsapp.net'
const settle = () => new Promise((resolve) => setTimeout(resolve, 50))
const codeOf = (fn) => {
	try {
		fn()
	} catch (err) {
		return err.code
	}
	return undefined
}
const codeOfAsync = async (fn) => {
	try {
		await fn()
	} catch (err) {
		return err.code
	}
	return undefined
}

const makeService = (options = {}) => {
	const bus = new TypedBus()
	const events = {
		receipts: [],
		media: [],
		decryptFailure: [],
		retryNotFound: [],
		updates: [],
		upserts: [],
		viewOnce: []
	}
	bus.on('message-receipt.update', (p) => events.receipts.push(p))
	bus.on('messages.media-update', (p) => events.media.push(p))
	bus.on('messages.decrypt-failure', (p) => events.decryptFailure.push(p))
	bus.on('messages.retry-not-found', (p) => events.retryNotFound.push(p))
	bus.on('messages.update', (p) => events.updates.push(p))
	bus.on('messages.upsert', (p) => events.upserts.push(p))
	bus.on('messages.view-once-unavailable', (p) => events.viewOnce.push(p))
	const handlers = new Map()
	const sent = []
	const bundles = []
	let rotateCalls = 0
	const signal = {
		encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([1]) }),
		encryptForGroup: async () => new Uint8Array([1]),
		createGroupSession: async () => ({ distributionMessage: new Uint8Array([1]), keyId: 7 }),
		// HB-1044: membership shrink demands rotation; the stub
		// rotates to a fresh keyId so sends proceed.
		rotateGroupSession: async () => ({ distributionMessage: new Uint8Array([1]), keyId: 8 + (rotateCalls += 1) }),
		processPeerBundle: async (peer, bundle) => bundles.push(bundle),
		decryptFromPeer: async () => options.decryptBytes ?? buildMessageProto({ text: 'halo' }),
		decryptFromGroup: async () => options.decryptBytes ?? buildMessageProto({ text: 'halo' }),
		processGroupDistribution: async () => {},
		resetPeer: async () => {},
		ownPreKeyBundle: async () => ({}),
		identityKeyPair: async () => ({}),
		registrationId: async () => 1,
		peerSessionInfo: async () => undefined
	}
	const port = {
		signal,
		identity: { pnFor: () => undefined, lidFor: () => undefined, linkAltClaim: () => false },
		sendNode: (node) => {
			sent.push(node)
			return options.sendNodeResult
		},
		onNode: (tag, handler) => {
			if (!handlers.has(tag)) handlers.set(tag, new Set())
			handlers.get(tag).add(handler)
			return () => { handlers.get(tag).delete(handler) } // fix2024: void ack; delete() boolean is a refused primitive ack
		},
		creds: () => ({ me: { id: SELF } })
	}
	const svc = new MessagesService(port, bus, {
		sleep: async () => {},
		now: () => 1700000000000,
		...(options.store ? { store: options.store } : {})
	})
	svc.start()
	const inject = (node) => {
		for (const handler of [...(handlers.get(node.tag) ?? [])]) handler(node)
	}
	return { svc, events, inject, sent, bus, bundles }
}

// ---- HB-1018 add. 19: control characters on the send path -------------------

test('HB-1018 add. 19: send refuses control-bearing chat, message id and group member', async () => {
	const h = makeService()
	try {
		assert.equal(await codeOfAsync(() => h.svc.send('628111\u0001@s.whatsapp.net', { text: 'x' })), 'messages/invalid-input')
		assert.equal(
			await codeOfAsync(() => h.svc.send(PEER, { text: 'x' }, { messageId: 'ABC\u0000DEF\u007f' })),
			'messages/invalid-input'
		)
		assert.equal(
			await codeOfAsync(() => h.svc.send(GROUP, { text: 'x' }, { groupMembers: ['628333\u0001@s.whatsapp.net'] })),
			'messages/invalid-input'
		)
		assert.equal(h.sent.length, 0)
	} finally {
		h.svc.dispose()
	}
})

test('HB-1018 add. 19: scheduled, broadcast, queue and mention guards refuse control characters', async () => {
	const key = generateRevealKey()
	assert.equal(
		codeOf(() =>
			encodeScheduledMessage(
				{ chatId: '628111\u0001@s.whatsapp.net', sendAtSeconds: 1700003600, nowSeconds: 1700000000, content: { text: 'x' } },
				key
			)
		),
		'scheduled/invalid-input'
	)
	assert.equal(codeOf(() => validateBroadcastJidList(['123\u0001@broadcast'])), 'service/broadcast-invalid-list')
	assert.equal(
		codeOf(() => buildMessageProto({ extendedText: { text: 'x', mentions: ['628333\u0001@s.whatsapp.net'] } })),
		'content/invalid-mentions'
	)
	const queue = createSendQueue(async () => 'ok')
	assert.equal(await codeOfAsync(() => queue.send('628111\u0001@s.whatsapp.net', { text: 'x' })), 'runtime/send-queue-invalid-entry')
	queue.dispose()
})

// ---- HB-1031: scheduled envelope decode symmetry -----------------------------

test('HB-1031: decode refuses ghost chatId/id, unsafe sendAt and duplicated fields', () => {
	const key = generateRevealKey()
	const good = encodeScheduledMessage(
		{ chatId: PEER, sendAtSeconds: 1700003600, nowSeconds: 1700000000, content: { text: 'jadwal' }, id: 'S1' },
		key
	)
	assert.equal(decodeScheduledMessage(good.bytes, key).id, 'S1')
	const payload = new Uint8Array([1, 2, 3])
	const ghost = new ProtoWriter().stringField(1, ' ').varintField(2, 1700003600).bytesField(3, payload).stringField(4, ' ').finish()
	assert.equal(codeOf(() => decodeScheduledMessage(ghost, key)), 'scheduled/invalid-envelope')
	const huge = new ProtoWriter()
		.stringField(1, PEER)
		.varintField(2, 18446744073709551615n)
		.bytesField(3, payload)
		.finish()
	assert.equal(codeOf(() => decodeScheduledMessage(huge, key)), 'scheduled/invalid-envelope')
	const dup = new ProtoWriter()
		.stringField(1, ' ')
		.stringField(1, PEER)
		.varintField(2, 1700003600)
		.bytesField(3, payload)
		.finish()
	assert.equal(codeOf(() => decodeScheduledMessage(dup, key)), 'scheduled/invalid-envelope')
})

// ---- HB-1007 add. 4: wrong-row store records ---------------------------------

test('HB-1007 add. 4: a wrong-row store record sends no read receipt and answers no retry', async () => {
	const wrongRow = {
		id: 'OTHER',
		chatId: '628999@s.whatsapp.net',
		from: '628999@s.whatsapp.net',
		fromMe: true,
		content: { text: 'SECRET-OTHER' },
		timestamp: 1
	}
	const store = { get: () => wrongRow, getInbound: () => wrongRow, upsert: () => {} }
	const h = makeService({ store })
	try {
		assert.equal(h.svc.readMessages(PEER, ['M1']), 0)
		h.inject({ tag: 'receipt', attrs: { from: PEER, id: 'M1', type: 'retry' }, content: [] })
		await settle()
		assert.equal(h.events.retryNotFound.length, 1)
		assert.equal(h.events.retryNotFound[0].reason, 'not-in-store')
		assert.equal(h.sent.length, 0)
	} finally {
		h.svc.dispose()
	}
})

// ---- HB-982 add. 3: inbound proto collection caps ----------------------------

const listMessage = (sections, rows) => {
	const inner = new ProtoWriter().stringField(1, 'Menu').stringField(3, 'Pilih')
	for (let s = 0; s < sections; s++) {
		const section = new ProtoWriter()
		for (let r = 0; r < rows; r++) {
			// HB-609 addendum 78 (batch 3.0.23): parse dedupes rows
			// by id like encode, so fixture ids are distinct per
			// section to keep both sections represented.
			section.bytesField(2, new ProtoWriter().stringField(1, `R${s}-${r}`).stringField(3, `r${s}-${r}`).finish())
		}
		inner.bytesField(5, section.finish())
	}
	return new ProtoWriter().bytesField(36, inner.finish()).finish()
}

test('HB-982 add. 3: parsed list sections x rows are capped per level and in total', () => {
	assert.equal(codeOf(() => parseMessageProto(listMessage(300, 300))), 'content/invalid-interactive')
	assert.equal(codeOf(() => parseMessageProto(listMessage(5, 300))), 'content/invalid-interactive')
	const parsed = parseMessageProto(listMessage(2, 3))
	assert.equal(parsed.content.list.sections.length, 2)
})

test('HB-982 add. 3: parsed buttons, contacts, stickerPack, carousel and bot-forwarded subs are capped', () => {
	const buttonsInner = new ProtoWriter().stringField(6, 'Pilih')
	for (let i = 0; i < 300; i++) {
		buttonsInner.bytesField(9, new ProtoWriter().stringField(1, `b${i}`).finish())
	}
	assert.equal(
		codeOf(() => parseMessageProto(new ProtoWriter().bytesField(42, buttonsInner.finish()).finish())),
		'content/invalid-interactive'
	)
	const contactsInner = new ProtoWriter()
	for (let i = 0; i < 300; i++) {
		contactsInner.bytesField(2, new ProtoWriter().stringField(1, `N${i}`).stringField(16, 'v').finish())
	}
	assert.equal(
		codeOf(() => parseMessageProto(new ProtoWriter().bytesField(13, contactsInner.finish()).finish())),
		'content/invalid-contacts'
	)
	const packInner = new ProtoWriter().stringField(1, 'p').stringField(2, 'n').stringField(3, 'pub')
	for (let i = 0; i < 300; i++) {
		packInner.bytesField(4, new ProtoWriter().stringField(1, `s${i}.webp`).finish())
	}
	assert.equal(
		codeOf(() => parseMessageProto(new ProtoWriter().bytesField(86, packInner.finish()).finish())),
		'content/invalid-sticker-pack'
	)
	const rich = new ProtoWriter()
	for (let i = 0; i < 65; i++) {
		rich.bytesField(2, new ProtoWriter().stringField(3, `t${i}`).finish())
	}
	const forwarded = new ProtoWriter().bytesField(
		104,
		new ProtoWriter().bytesField(1, new ProtoWriter().bytesField(97, rich.finish()).finish()).finish()
	)
	assert.equal(codeOf(() => parseMessageProto(forwarded.finish())), 'content/invalid-rich')
})

// ---- HB-1018 add. 21: control characters on receive --------------------------

test('HB-1018 add. 21: a control-bearing from/id is refused, ghost mention/quoted dropped', async () => {
	const h = makeService()
	try {
		h.inject({
			tag: 'message',
			attrs: { from: '628111\u0001@s.whatsapp.net', id: 'M1', type: 'text' },
			content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: new Uint8Array([1]) }]
		})
		await settle()
		assert.equal(h.events.decryptFailure.length, 1)
		assert.equal(h.events.decryptFailure[0].code, 'messages/missing-address')
		assert.equal(h.events.upserts.length, 0)
	} finally {
		h.svc.dispose()
	}
	const context = new ProtoWriter()
		.stringField(1, 'Q1\u0001')
		.stringField(2, PEER)
		.stringField(4, PEER)
		.stringField(15, '628333\u0001@s.whatsapp.net')
		.stringField(15, '628444@s.whatsapp.net')
	const inner = new ProtoWriter().stringField(1, 'halo').bytesField(17, context.finish())
	const parsed = parseMessageProto(new ProtoWriter().bytesField(6, inner.finish()).finish())
	assert.deepEqual(parsed.content.extendedText.mentions, ['628444@s.whatsapp.net'])
	assert.equal(parsed.content.extendedText.quoted, undefined)
})

// ---- HB-1034: encrypted edit author gate -------------------------------------

test('HB-1034: a non-author encrypted edit is refused, the author edit still lands', async () => {
	const secret = new Uint8Array(32).fill(0x5a)
	const iv = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12])
	const author = PEER
	const attacker = '628333@s.whatsapp.net'
	const encryptFor = (editor) => {
		const key = deriveMessageEditKey(secret, 'ORIG1', author, editor)
		const cipher = createCipheriv('aes-256-gcm', Buffer.from(key), Buffer.from(iv))
		const body = Buffer.concat([cipher.update(Buffer.from(buildMessageProto({ text: 'PALSU' }))), cipher.final()])
		return new Uint8Array(Buffer.concat([body, cipher.getAuthTag()]))
	}
	const addon = (editor) =>
		buildMessageProto({
			secretEncryptedMessage: {
				targetMessageKey: { chat: GROUP, id: 'ORIG1', fromMe: false, participant: author },
				encPayload: encryptFor(editor),
				encIv: iv,
				secretEncType: 2
			}
		})
	const store = new MemoryMessageStore()
	store.upsert(GROUP, {
		id: 'ORIG1',
		chatId: GROUP,
		from: author,
		fromMe: false,
		content: { text: 'asli' },
		timestamp: 1,
		messageSecret: secret
	})
	const h = makeService({ store, decryptBytes: addon(attacker) })
	try {
		h.inject({
			tag: 'message',
			attrs: { from: GROUP, participant: attacker, id: 'EDIT-FORGE', type: 'text' },
			content: [{ tag: 'enc', attrs: { v: '2', type: 'skmsg' }, content: new Uint8Array([1]) }]
		})
		await settle()
		assert.equal(h.events.updates.length, 0)
		assert.ok(h.events.decryptFailure.some((e) => e.code === 'messages/edit-author-mismatch'))
	} finally {
		h.svc.dispose()
	}
	const h2 = makeService({ store, decryptBytes: addon(author) })
	try {
		h2.inject({
			tag: 'message',
			attrs: { from: GROUP, participant: author, id: 'EDIT-OK', type: 'text' },
			content: [{ tag: 'enc', attrs: { v: '2', type: 'skmsg' }, content: new Uint8Array([1]) }]
		})
		await settle()
		assert.equal(h2.events.updates.length, 1)
		assert.deepEqual(h2.events.updates[0].updates[0].message, { text: 'PALSU' })
	} finally {
		h2.svc.dispose()
	}
})

// ---- HB-1018 add. 27: receipt/view-once identifier residue -------------------

test('HB-1018 add. 27: control receipt fields drop, pushName caps, rmrData is reserved', async () => {
	const h = makeService()
	try {
		h.inject({
			tag: 'receipt',
			attrs: { from: GROUP, id: 'R1', type: 'read', participant: '628333\u0001@s.whatsapp.net' },
			content: []
		})
		h.inject({
			tag: 'receipt',
			attrs: { from: PEER, id: 'R2', type: 'mediaretry' },
			content: [{ tag: 'rmr', attrs: { rmrData: 'ghost', keep: 'yes' }, content: new Uint8Array([9]) }]
		})
		h.inject({
			tag: 'notification',
			attrs: { type: 'view_once_unavailable_fanout', from: PEER, id: 'V1', pushName: 'x'.repeat(300) },
			content: []
		})
		await settle()
		assert.equal(h.events.receipts.length, 1)
		assert.equal(h.events.receipts[0].receipts[0].participant, undefined)
		assert.equal(h.events.media.length, 1)
		assert.deepEqual([...h.events.media[0].updates[0].rmrData], [9])
		assert.equal(h.events.media[0].updates[0].keep, 'yes')
		assert.equal(h.events.viewOnce.length, 1)
		assert.equal(h.events.viewOnce[0].pushName, undefined)
	} finally {
		h.svc.dispose()
	}
})

// ---- HB-811 add. 2: observable retry drops -----------------------------------

test('HB-811 add. 2: whitespace participant falls back and whitespace id is observable', async () => {
	const h = makeService()
	try {
		h.inject({
			tag: 'receipt',
			attrs: { to: GROUP, from: PEER, participant: 'a b', id: 'G1', type: 'retry' },
			content: []
		})
		h.inject({ tag: 'receipt', attrs: { from: PEER, id: 'a b', type: 'retry' }, content: [] })
		await settle()
		assert.equal(h.events.retryNotFound.length, 2)
		// The two receipts ride different chains (group vs 1:1);
		// cross-chain emit order is not guaranteed (HB-885), and
		// the group branch now awaits holder hydration
		// (HB-1044 addendum 1) — assert the pair, not the order.
		assert.deepEqual(
			h.events.retryNotFound.map((event) => event.chatId).sort(),
			[GROUP, PEER].sort()
		)
	} finally {
		h.svc.dispose()
	}
})

// ---- HB-982 add. 13: bounded materialisation on receive/retry ----------------

test('HB-982 add. 13: participants and rmr attrs stop reading at the cap, readMessages caps the batch', async () => {
	const h = makeService()
	try {
		let participantReads = 0
		const entries = Array.from({ length: 5000 }, (_, i) => ({
			tag: 'participant',
			attrs: { key: `628${100000 + i}@s.whatsapp.net`, message_id: `M${i}` },
			content: []
		}))
		const counted = new Proxy(entries, {
			get(target, prop, receiver) {
				if (typeof prop === 'string' && /^\d+$/.test(prop)) participantReads++
				return Reflect.get(target, prop, receiver)
			}
		})
		h.inject({
			tag: 'receipt',
			attrs: { from: GROUP, id: 'R1', type: 'read' },
			content: [{ tag: 'participants', attrs: {}, content: counted }]
		})
		await settle()
		assert.equal(h.events.receipts[0].receipts.length, 1024)
		assert.ok(participantReads <= 8193, `participant reads ${participantReads}`) // HB-982 addendum 59: examined budget is separate from the 1024 copied cap
		assert.equal(
			codeOf(() => h.svc.readMessages(PEER, Array.from({ length: 20000 }, (_, i) => `M${i}`))),
			'messages/invalid-input'
		)
	} finally {
		h.svc.dispose()
	}
})

// ---- HB-1004 add. 63: attrs getter flip --------------------------------------

test('HB-1004 add. 63: a flipping attrs.from getter does not throw raw out of the retry gate', async () => {
	const h = makeService()
	try {
		let reads = 0
		const attrs = { id: 'M1', type: 'retry' }
		Object.defineProperty(attrs, 'from', {
			enumerable: true,
			get() {
				reads++
				return reads === 1 ? PEER : 42
			}
		})
		h.inject({ tag: 'receipt', attrs, content: [] })
		await settle()
		assert.equal(reads, 1)
		assert.equal(h.events.retryNotFound.length, 1)
	} finally {
		h.svc.dispose()
	}
})

// ---- HB-982 add. 4: encode-side collection caps ------------------------------

test('HB-982 add. 4: encode caps buttons, list, contacts, interactive, stickerPack, album, pollResult', () => {
	assert.equal(
		codeOf(() =>
			buildMessageProto({
				buttons: { contentText: 'x', buttons: Array.from({ length: 300 }, (_, i) => ({ buttonId: `b${i}`, displayText: 'B' })) }
			})
		),
		'content/invalid-interactive'
	)
	assert.equal(
		codeOf(() =>
			buildMessageProto({
				list: {
					title: 't',
					buttonText: 'b',
					sections: Array.from({ length: 5 }, () => ({
						rows: Array.from({ length: 300 }, (_, i) => ({ title: 'r', rowId: `r${i}` }))
					}))
				}
			})
		),
		'content/invalid-interactive'
	)
	assert.equal(
		codeOf(() =>
			buildMessageProto({
				contacts: { list: Array.from({ length: 300 }, (_, i) => ({ displayName: `N${i}`, vcard: 'v' })) }
			})
		),
		'content/invalid-contacts'
	)
	assert.equal(
		codeOf(() =>
			buildMessageProto({
				interactive: { buttons: Array.from({ length: 300 }, (_, i) => ({ name: 'quick_reply', paramsJson: JSON.stringify({ id: `b${i}` }) })) }
			})
		),
		'content/invalid-interactive'
	)
	assert.equal(
		codeOf(() =>
			buildMessageProto({
				stickerPack: {
					stickerPackId: 'p',
					name: 'n',
					publisher: 'pub',
					stickers: Array.from({ length: 300 }, (_, i) => ({ emojis: Array.from({ length: 100 }, (_, j) => String.fromCodePoint(0x1f600 + ((i + j) % 500))) }))
				}
			})
		),
		'content/invalid-sticker-pack'
	)
	assert.equal(
		codeOf(() =>
			buildMessageProto({
				album: { items: Array.from({ length: 100 }, (_, i) => ({ image: { url: `https://mmg.whatsapp.net/a${i}.jpg`, mimetype: 'image/jpeg' } })) }
			})
		),
		'content/invalid-album'
	)
	assert.equal(
		codeOf(() =>
			buildMessageProto({
				pollResult: { name: 'p', votes: Array.from({ length: 300 }, (_, i) => ({ optionName: `o${i}`, count: 1 })) }
			})
		),
		'content/invalid-poll-result'
	)
})

// ---- HB-970 add. 1: groupMembers bounded snapshot ----------------------------

test('HB-970 add. 1: an oversized groupMembers list is refused after cap+1 element reads', async () => {
	const h = makeService()
	try {
		let reads = 0
		const members = new Proxy(
			Array.from({ length: 100000 }, (_, i) => `628${100000 + i}@s.whatsapp.net`),
			{
				get(target, prop, receiver) {
					if (typeof prop === 'string' && /^\d+$/.test(prop)) reads++
					return Reflect.get(target, prop, receiver)
				}
			}
		)
		assert.equal(
			await codeOfAsync(() => h.svc.send(GROUP, { text: 'x' }, { groupMembers: members })),
			'messages/invalid-input'
		)
		// HB-970 addendum 2 (batch 3.0.23): the cap is the
		// 1024 roster ceiling, so cap+1 reads is 1025.
		assert.ok(reads <= 1025, `member reads ${reads}`)
	} finally {
		h.svc.dispose()
	}
})

// ---- HB-982 add. 5: native-flow collection caps ------------------------------

test('HB-982 add. 5: relay gate, review_and_pay and legacy conversion cap their collections', () => {
	assert.equal(
		codeOf(() =>
			prepareNativeFlowMessageForRelay({
				buttons: Array.from({ length: 10000 }, () => ({ name: 'quick_reply', buttonParamsJson: '{}' }))
			})
		),
		'content/native-flow-invalid-button'
	)
	const amount = { value: 100, offset: 0 }
	assert.equal(
		codeOf(() =>
			validateReviewAndPayParams({
				currency: 'IDR',
				reference_id: 'ref-1',
				type: 'physical',
				order: {
					items: Array.from({ length: 20000 }, () => ({ amount })),
					subtotal: { value: 2000000, offset: 0 },
					total_amount: { value: 2000000, offset: 0 }
				},
				payment_settings: Array.from({ length: 20000 }, (_, i) => ({ identifier: `pay-${i}` }))
			})
		),
		'content/review-pay-invalid-order'
	)
	assert.equal(
		codeOf(() =>
			convertLegacyInteractive({
				buttons: {
					contentText: 'x',
					buttons: Array.from({ length: 1000 }, (_, i) => ({ buttonId: `b${i}`, displayText: 'B' }))
				}
			})
		),
		'content/legacy-interactive-invalid'
	)
})

// ---- HB-676 add. 32: frozen clock send queue ---------------------------------

test('HB-676 add. 32: a frozen clock with instant sleep settles structured instead of spinning', async () => {
	let sleeps = 0
	const queue = createSendQueue(async () => 'ok', {
		minDelayMs: 1000,
		now: () => 1700000000000,
		sleep: async () => {
			sleeps++
		}
	})
	assert.equal(await queue.send(PEER, { text: 'satu' }), 'ok')
	assert.equal(await codeOfAsync(() => queue.send(PEER, { text: 'dua' })), 'runtime/send-queue-wait-failed')
	assert.ok(sleeps <= 16, `sleeps ${sleeps}`)
	queue.dispose()
	// Control: a clock that advances per sleep resolves normally.
	let clock = 1700000000000
	const queue2 = createSendQueue(async () => 'ok', {
		minDelayMs: 1000,
		now: () => clock,
		sleep: async (ms) => {
			clock += ms
		}
	})
	assert.equal(await queue2.send(PEER, { text: 'satu' }), 'ok')
	assert.equal(await queue2.send(PEER, { text: 'dua' }), 'ok')
	queue2.dispose()
})

// ---- HB-1004 add. 58: relay sender pin ---------------------------------------

test('HB-1004 add. 58: relay sender.send is pinned across location+card, sticker, broadcast, review_and_pay', async () => {
	const calls = []
	let reads = 0
	const sender = {}
	Object.defineProperty(sender, 'send', {
		get() {
			reads++
			const label = reads === 1 ? 'A' : 'B'
			return async () => {
				calls.push(label)
				return { id: 'LOC1' }
			}
		}
	})
	await sendLocationButtonCard(sender, PEER, { latitude: 1, longitude: 2, name: 'Tempat' })
	assert.deepEqual(calls, ['A', 'A'])
	assert.equal(reads, 1)

	const throwing = {}
	let throwReads = 0
	Object.defineProperty(throwing, 'send', {
		get() {
			throwReads++
			if (throwReads === 1) return async () => ({})
			throw new Error('getter-boom')
		}
	})
	await sendStickerReaction(throwing, PEER, { chat: PEER, id: 'S1' }, '🔥')
	assert.equal(throwReads, 1)

	const broadcastCalls = []
	let broadcastReads = 0
	const broadcastSender = {}
	Object.defineProperty(broadcastSender, 'send', {
		get() {
			broadcastReads++
			const label = broadcastReads === 1 ? 'A' : 'B'
			return async () => { broadcastCalls.push(label) } // fix2005: void ack; push() number is a refused primitive ack
		}
	})
	const relay = new BroadcastRelay(broadcastSender)
	await relay.relay(['111@broadcast', '222@broadcast'], { text: 'halo' })
	assert.deepEqual(broadcastCalls, ['A', 'A'])
	assert.equal(broadcastReads, 1)

	let payReads = 0
	const payCalls = []
	const paySender = {}
	Object.defineProperty(paySender, 'send', {
		get() {
			payReads++
			const label = payReads === 1 ? 'A' : 'B'
			return async () => { payCalls.push(label) } // fix1964: void ack; push() number is a refused primitive ack
		}
	})
	await sendReviewAndPay(paySender, PEER, {
		currency: 'IDR',
		referenceId: 'ref-1',
		type: 'physical',
		items: [{ amount: { value: 100, offset: 0 } }],
		paymentSettings: { identifier: 'pay-real-1' }
	})
	assert.deepEqual(payCalls, ['A'])
	assert.equal(payReads, 1)
})

// ---- HB-982 add. 14: retained/materialised collection bounds -----------------

test('HB-982 add. 14: snapshot budget, carousel bounded snapshot and deferred cap', () => {
	let reads = 0
	const extra = new Proxy(Array.from({ length: 100000 }, (_, i) => i), {
		get(target, prop, receiver) {
			if (typeof prop === 'string' && /^\d+$/.test(prop)) reads++
			return Reflect.get(target, prop, receiver)
		}
	})
	assert.equal(codeOf(() => snapshotPlainValue({ text: 'x', extra })), 'content/invalid-shape')
	assert.ok(reads <= 16385, `snapshot reads ${reads}`)

	let cardReads = 0
	const cards = new Proxy(
		Array.from({ length: 20000 }, () => ({ content: { interactive: { bodyText: 'x' } }, deferred: [] })),
		{
			get(target, prop, receiver) {
				if (typeof prop === 'string' && /^\d+$/.test(prop)) cardReads++
				return Reflect.get(target, prop, receiver)
			}
		}
	)
	assert.equal(codeOf(() => new CarouselBuilder().addCard(cards)), 'content/builder-invalid-input')
	assert.ok(cardReads <= 2049, `card reads ${cardReads}`) // HB-982 add.161: examined budget MAX*64
	assert.equal(
		codeOf(() =>
			new CarouselBuilder().addCard([
				{ content: { interactive: { bodyText: 'x' } }, deferred: Array.from({ length: 100000 }, () => ({})) }
			])
		),
		'content/builder-invalid-input'
	)
})

test('HB-982 add. 14: distribution holders per group are capped with oldest eviction', async () => {
	const h = makeService()
	try {
		const batch = (start) => Array.from({ length: 256 }, (_, i) => `628${start + i}@s.whatsapp.net`)
		for (let b = 0; b < 5; b++) {
			await h.svc.send(GROUP, { text: `batch-${b}` }, { groupMembers: batch(100000 + b * 1000) })
		}
		const before = h.sent.length
		await h.svc.send(GROUP, { text: 'batch-0-lagi' }, { groupMembers: batch(100000) })
		const redistributed = h.sent.slice(before).filter((node) => node.attrs?.to !== GROUP)
		assert.equal(redistributed.length, 256)
	} finally {
		h.svc.dispose()
	}
})

// ---- HB-1004 add. 64: builder/relay getter pin --------------------------------

test('HB-1004 add. 64: builder sender, audio params and location buttonId are read once', async () => {
	const calls = []
	let reads = 0
	const sender = {}
	Object.defineProperty(sender, 'send', {
		get() {
			reads++
			const label = reads === 1 ? 'A' : 'B'
			return async () => { calls.push(label) } // fix1964: void ack; push() number is a refused primitive ack
		}
	})
	const builder = new ButtonBuilder(sender)
	builder.setBody('Pilih')
	builder.addReply('Ya', 'ya')
	await builder.send(PEER)
	assert.deepEqual(calls, ['A'])
	assert.equal(reads, 1)

	let paramReads = 0
	const params = {}
	Object.defineProperty(params, 'targetLufs', {
		enumerable: true,
		get() {
			paramReads++
			if (paramReads === 1) return -16
			throw new Error('getter-boom')
		}
	})
	assert.equal(validateAudioNormalizeParams(params).targetLufs, -16)
	assert.equal(paramReads, 1)

	let buttonReads = 0
	const spec = { latitude: 1, longitude: 2, name: 'Tempat' }
	Object.defineProperty(spec, 'buttonId', {
		enumerable: true,
		get() {
			buttonReads++
			if (buttonReads === 1) return 'open'
			throw new Error('getter-boom')
		}
	})
	const built = buildLocationButtonCard(spec)
	assert.ok(built.cardBytes.length > 0)
	assert.equal(buttonReads, 1)
})

// ---- HB-982 add. 20 / HB-1004 add. 70: retry bundle parser ------------------

const bundleProvider = new EngineSignalProvider(new InMemorySignalStore())
const genuineBundle = await bundleProvider.ownPreKeyBundle({ oneTimeCount: 1 })
const genuineIdentity = (await bundleProvider.identityKeyPair()).publicKey.slice(1)
const bundleReceipt = (id, mutate) => {
	const keys = {
		tag: 'keys',
		attrs: {},
		content: [
			{ tag: 'type', attrs: {}, content: new Uint8Array([5]) },
			{ tag: 'identity', attrs: {}, content: genuineIdentity },
			{
				tag: 'skey',
				attrs: {},
				content: [
					{ tag: 'id', attrs: {}, content: new Uint8Array([genuineBundle.signedPreKey.keyId]) },
					{ tag: 'value', attrs: {}, content: genuineBundle.signedPreKey.keyPair.publicKey.slice(1) },
					{ tag: 'signature', attrs: {}, content: genuineBundle.signedPreKey.signature }
				]
			}
		]
	}
	const node = {
		tag: 'receipt',
		attrs: { from: PEER, id, type: 'retry' },
		content: [{ tag: 'registration', attrs: {}, content: new Uint8Array([42]) }, keys]
	}
	if (mutate !== undefined) mutate(node, keys)
	return node
}
const seededStore = () => {
	const store = new MemoryMessageStore()
	store.upsert(PEER, { id: 'M1', chatId: PEER, from: SELF, fromMe: true, content: { text: 'x' }, timestamp: 1 })
	return store
}
const shadowLength = (bytes, claimed) => {
	Object.defineProperty(bytes, 'byteLength', { value: claimed })
	return bytes
}

test('HB-982 add. 20: retry bundle parser stops reading junk children at the cap', async () => {
	const h = makeService({ store: seededStore() })
	try {
		let reads = 0
		const junk = Array.from({ length: 100000 }, () => ({ tag: 'junk', attrs: {}, content: [] }))
		const counted = new Proxy([...junk, ...bundleReceipt('M1').content], {
			get(target, prop, receiver) {
				if (typeof prop === 'string' && /^\d+$/.test(prop)) reads++
				return Reflect.get(target, prop, receiver)
			}
		})
		h.inject({ tag: 'receipt', attrs: { from: PEER, id: 'M1', type: 'retry' }, content: counted })
		await settle()
		assert.ok(reads <= 260, `child reads ${reads}`) // HB-982 addendum 59: two bundle levels at 128 examined each
		assert.equal(h.bundles.length, 0)
	} finally {
		h.svc.dispose()
	}
	const control = makeService({ store: seededStore() })
	try {
		control.inject(bundleReceipt('M1'))
		await settle()
		assert.equal(control.bundles.length, 1)
		assert.equal(control.bundles[0].registrationId, 42)
	} finally {
		control.svc.dispose()
	}
})

test('HB-1004 add. 70: shadow byteLength cannot smuggle short identity/signature/registration', async () => {
	const mutations = [
		(node, keys) => {
			keys.content[1].content = shadowLength(new Uint8Array([1]), 32)
		},
		(node, keys) => {
			keys.content[2].content[2].content = shadowLength(new Uint8Array([1]), 64)
		},
		(node) => {
			node.content[0].content = shadowLength(new Uint8Array(100).fill(0), 6)
			node.content[0].content[99] = 42
		}
	]
	for (const mutate of mutations) {
		const h = makeService({ store: seededStore() })
		try {
			h.inject(bundleReceipt('M1', mutate))
			await settle()
			assert.equal(h.bundles.length, 0)
		} finally {
			h.svc.dispose()
		}
	}
})

// ---- HB-676 add. 40: then() returning a rejected promise --------------------

test('HB-676 add. 40: foreign thenables returning rejected promises stay isolated', async () => {
	let unhandled = 0
	const onUnhandled = () => {
		unhandled++
	}
	process.on('unhandledRejection', onUnhandled)
	const evilThenable = {
		then() {
			return Promise.reject(new Error('then-return-boom'))
		}
	}
	try {
		const h = makeService()
		try {
			h.svc.onContent = () => evilThenable
			h.inject({
				tag: 'message',
				attrs: { from: PEER, id: 'M9', type: 'text' },
				content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: new Uint8Array([1]) }]
			})
			await settle()
			assert.equal(h.events.upserts.length, 1)
		} finally {
			h.svc.dispose()
		}
		const store = new MemoryMessageStore()
		store.upsert(PEER, { id: 'M1', chatId: PEER, from: PEER, fromMe: false, content: { text: 'x' }, timestamp: 1 })
		const h2 = makeService({ store, sendNodeResult: evilThenable })
		try {
			// Batch 3.1.2 amendment (fix1917): the count defers
			// into a Promise<number> until the port ack is
			// judged — this thenable never calls back, so the
			// count stays pending instead of counting the
			// handoff as sent; its returned rejection must
			// still stay isolated (asserted below).
			const pending = h2.svc.readMessages(PEER, ['M1'])
			assert.ok(pending instanceof Promise, 'an unjudged ack defers the count')
			await settle()
		} finally {
			h2.svc.dispose()
		}
		assert.equal(unhandled, 0)
	} finally {
		process.off('unhandledRejection', onUnhandled)
	}
})
