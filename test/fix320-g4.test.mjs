// fix320-g4.test.mjs — batch 3.0.20 cluster G4 (HB-1018 addenda 34-55).
// The identifier/display guard family: C1 controls, bidi overrides and
// zero-width characters (plus lone surrogates) used to pass guards that
// only refused whitespace/C0/DEL, minting ghost slots and spoofable
// display fields. Fully offline against stubs and pure builders.

import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync } from 'node:crypto'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/bus.js'
import { createClient } from '../dist/esm/client/index.js'
import { composeClientPayload } from '../dist/esm/client/payload.js'
import { resolveOutboundAddress } from '../dist/esm/identity/identity.js'
import { normalizeCredentials, snapshotCredentials } from '../dist/esm/kernel/session/creds.js'
import {
	buildCompanionFinishNode,
	buildPairingCompanionHelloNode,
	classifyNodeError
} from '../dist/esm/kernel/session/pairing-code.js'
import { buildOutgoing } from '../dist/esm/services/content.js'
import { computeMediaEncSha256 } from '../dist/esm/services/media.js'
import { buildExternalAdReplyContext } from '../dist/esm/services/external-ad-reply.js'
import { isCleanIdentifier } from '../dist/esm/services/iq.js'
import { buildSocialPreview } from '../dist/esm/services/link-preview.js'
import { isValidMediaDirectPath, isValidMediaDownloadUrl } from '../dist/esm/services/media.js'
import { inspectMediaDownload } from '../dist/esm/services/media-inspect.js'
import { ButtonBuilder } from '../dist/esm/services/message-builder.js'
import { MessagesService } from '../dist/esm/services/messages.js'
import { convertLegacyInteractive } from '../dist/esm/services/native-flow.js'
import { NewsletterVotePoll } from '../dist/esm/services/newsletter-vote-poll.js'
import { buildPaymentReminder } from '../dist/esm/services/payment.js'
import { buildPdoResendKeys } from '../dist/esm/services/pdo-resend.js'
import { PollManager } from '../dist/esm/services/poll.js'
import { buildQuizPoll } from '../dist/esm/services/quiz-poll.js'
import { validateBroadcastJidList, validateKeepMessageKey } from '../dist/esm/services/relay-extras.js'
import { buildScheduledMsgMetaNode } from '../dist/esm/services/scheduled.js'
import { buildRichEdit } from '../dist/esm/services/rich-message.js'
import { buildRichMenu } from '../dist/esm/services/rich-menu.js'
import { SendQueue } from '../dist/esm/services/send-queue.js'
import { buildSticker } from '../dist/esm/services/sticker.js'
import { buildExifChunkData, readStickerExifFromWebP, writeWebpExif } from '../dist/esm/services/sticker-exif.js'
import { buildStatusViewReceiptNode } from '../dist/esm/services/status-interactions.js'
import { buildChannelSticker } from '../dist/esm/services/status-stickers.js'
import { extractStatusEntry, makeStatusStore } from '../dist/esm/services/status-store.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'
import { MemoryAuthKeyValueStore, RedisKeyValueStore, makeAuthStateFromStore } from '../dist/esm/store/auth-state.js'

let unhandled = 0
process.on('unhandledRejection', () => {
	unhandled += 1
})

const codeOf = (err) => (err && typeof err === 'object' && 'code' in err ? err.code : String(err))
const throwsCode = (fn, code) => assert.throws(fn, (err) => codeOf(err) === code)
const rejectsCode = async (fn, code) => assert.rejects(fn, (err) => codeOf(err) === code)
const tick = () => new Promise((resolve) => setTimeout(resolve, 200))

const C1 = '\u0085'
const BIDI = '\u202e'
const ZW = '\u200b'
const LONE = '\ud800'

// HB-625 addendum 19: saveSession refuses deep-shape garbage
// at save, so identifier tests seed a genuine record from a
// live pair instead of a stub JSON envelope.
const genuineSessionText = async () => {
	const storeA = new InMemorySignalStore()
	const storeB = new InMemorySignalStore()
	const a = new EngineSignalProvider(storeA)
	const b = new EngineSignalProvider(storeB)
	const bundleB = await b.ownPreKeyBundle({ oneTimeCount: 1 })
	await a.processPeerBundle('222', {
		registrationId: await b.registrationId(),
		identityKey: (await b.identityKeyPair()).publicKey,
		signedPreKey: { keyId: bundleB.signedPreKey.keyId, publicKey: bundleB.signedPreKey.keyPair.publicKey, signature: bundleB.signedPreKey.signature },
		oneTimePreKey: { keyId: bundleB.preKeys[0].keyId, publicKey: bundleB.preKeys[0].keyPair.publicKey }
	})
	await a.encryptForPeer('222', new TextEncoder().encode('hello'))
	return storeA.loadSession('222.1')
}

// HB-795 add. 43 (3.0.22): normalization proves pair consistency,
// so creds fixtures carry genuine X25519 pairs (one per fill).
const genuinePairs = new Map()
const genuinePair = (fillByte) => {
	if (!genuinePairs.has(fillByte)) {
		const { publicKey, privateKey } = generateKeyPairSync('x25519')
		genuinePairs.set(fillByte, {
			publicKey: new Uint8Array(publicKey.export({ type: 'spki', format: 'der' }).subarray(-32)),
			privateKey: new Uint8Array(privateKey.export({ type: 'pkcs8', format: 'der' }).subarray(-32))
		})
	}

	const pair = genuinePairs.get(fillByte)
	return { publicKey: new Uint8Array(pair.publicKey), privateKey: new Uint8Array(pair.privateKey) }
}
const genuineRawPair = (fillByte) => {
	const pair = genuinePair(fillByte)
	return { public: pair.publicKey, private: pair.privateKey }
}
const credsFixture = () => ({
	identityKey: genuinePair(1),
	noiseKey: genuinePair(3),
	registrationId: 7,
	me: { id: '628123@s.whatsapp.net', name: 'Aunu' }
})
const registrationFixture = {
	signedPreKey: { keyId: 1, publicKey: new Uint8Array(32).fill(3), signature: new Uint8Array(64).fill(4) }
}
const rawCreds = (me) => ({
	identityKey: genuineRawPair(1),
	noiseKey: genuineRawPair(3),
	registrationId: 7,
	me
})

// ---- HB-1018 add. 34/42: handshake payload fields + me.name ----------------

test('HB-1018 add. 34: C0/DEL handshake fields and me.name are refused', () => {
	for (const options of [{ mcc: '0\n0' }, { device: 'a\u0000b' }, { localeLanguageIso6391: 'en\u007f' }, { pushName: `Aunu\nInjected` }]) {
		throwsCode(() => composeClientPayload(credsFixture(), options, registrationFixture), 'session/bad-client-payload-options')
	}

	// Interior spaces stay legitimate display text (control).
	const built = composeClientPayload(credsFixture(), { pushName: 'Aunu Core' }, registrationFixture)
	assert.equal(built.pushName, 'Aunu Core')

	throwsCode(
		() => normalizeCredentials(rawCreds({ id: '628123@s.whatsapp.net', name: 'Aunu\nInjected' })),
		'session/bad-credentials'
	)
	const clean = normalizeCredentials(rawCreds({ id: '628123@s.whatsapp.net', name: 'Aunu Core' }))
	assert.equal(clean.me.name, 'Aunu Core')
	throwsCode(() => snapshotCredentials({ ...clean, me: { id: clean.me.id, name: 'x\u0001y' } }), 'session/bad-credentials')
})

test('HB-1018 add. 42: C1/bidi/zero-width payload, ref and classify residues are refused or stripped', () => {
	for (const options of [{ mcc: `0${C1}0` }, { device: `a${BIDI}b` }, { pushName: `A${ZW}b` }]) {
		throwsCode(() => composeClientPayload(credsFixture(), options, registrationFixture), 'session/bad-client-payload-options')
	}

	throwsCode(() => buildCompanionFinishNode(`ref${C1}x`), 'session/bad-pairing-ref')
	assert.ok(buildCompanionFinishNode('ref-clean'))

	const classified = classifyNodeError({
		tag: 'iq',
		attrs: {},
		content: [{ tag: 'error', attrs: { code: '500', text: `slow${BIDI}down${ZW}` } }]
	})
	assert.ok(classified)
	assert.ok(!classified.message.includes(BIDI) && !classified.message.includes(ZW), `classify kept invisibles: ${JSON.stringify(classified.message)}`)

	// Phone/code were already domain-bound (digits / pairing alphabet).
	throwsCode(
		() => buildPairingCompanionHelloNode({ phone: `62812${C1}3`, code: 'ABCD1234', ephemeralPublicKey: new Uint8Array(32) }),
		'session/bad-pairing-phone'
	)
	throwsCode(
		() => buildPairingCompanionHelloNode({ phone: '628123456', code: `ABC${ZW}1234`, ephemeralPublicKey: new Uint8Array(32) }),
		'session/bad-pairing-code'
	)
})

// ---- HB-1018 add. 35: EXIF reader mirrors the writer ------------------------

const chunkBytes = (fourCC, data) => {
	const out = new Uint8Array(8 + data.length + (data.length % 2))
	for (let i = 0; i < 4; i++) {
		out[i] = fourCC.charCodeAt(i)
	}

	new DataView(out.buffer).setUint32(4, data.length, true)
	out.set(data, 8)
	return out
}
const vp8lWebP = () => {
	const bits = 63 | (63 << 14)
	const data = new Uint8Array(6) /* batch 3.0.25 item 210: VP8L data byte past the header */
	data[0] = 0x2f
	new DataView(data.buffer).setUint32(1, bits, true)
	const body = chunkBytes('VP8L', data)
	const out = new Uint8Array(12 + body.length)
	out.set([0x52, 0x49, 0x46, 0x46], 0)
	new DataView(out.buffer).setUint32(4, 4 + body.length, true)
	out.set([0x57, 0x45, 0x42, 0x50], 8)
	out.set(body, 12)
	return out
}

test('HB-1018 add. 35: EXIF reader drops control-bearing fields and caps emojis at 64', () => {
	const dirty = writeWebpExif(
		vp8lWebP(),
		buildExifChunkData({
			'sticker-pack-id': 'pack id\u0001',
			'sticker-pack-name': 'Pack\u0001Name',
			'sticker-pack-publisher': 'Clean Publisher',
			emojis: [...Array.from({ length: 70 }, (_, i) => String.fromCodePoint(0x1f600 + i)), 'bad\u0001emoji']
		})
	)
	const read = readStickerExifFromWebP(dirty)
	assert.equal(read.packId, undefined)
	assert.equal(read.packName, undefined)
	assert.equal(read.packPublisher, 'Clean Publisher')
	assert.equal(read.emojis.length, 64)
	assert.ok(read.emojis.every((emoji) => !emoji.includes('\u0001')))
})

// ---- HB-1018 add. 36: rich key + poll ------------------------------------------------

test('HB-1018 add. 36: C0/DEL rich keys and blank/control poll fields are refused', async () => {
	const text = [{ kind: 'text', text: 'hi' }]
	throwsCode(() => buildRichEdit({ chat: '6281281@s.whatsapp.net', id: 'a\u0001b' }, text), 'content/rich-invalid-key')
	throwsCode(() => buildRichEdit({ chat: '6281281@s.whatsapp.net', id: 'ABC', participant: 'a\u007fb' }, text), 'content/rich-invalid-key')
	assert.ok(buildRichEdit({ chat: '6281281@s.whatsapp.net', id: 'ABC' }, text))

	const sent = []
	const polls = new PollManager({
		send: async (chatId, content) => {
			sent.push({ chatId, content })
			return { id: 'POLL1' }
		}
	})
	await rejectsCode(() => polls.createPoll('120363@g.us', '   ', ['A', 'B']), 'messages/invalid-poll')
	await rejectsCode(() => polls.createPoll('120363@g.us', 'Q?', ['  ', 'B']), 'messages/invalid-poll')
	await rejectsCode(() => polls.createPoll('120363@g.us', 'Q?', ['A', '\u0001']), 'messages/invalid-poll')
	await rejectsCode(() => polls.createPoll(`120363${C1}@g.us`, 'Q?', ['A', 'B']), 'messages/invalid-poll')
	assert.equal(sent.length, 0)
	const created = await polls.createPoll('120363@g.us', 'Q?', ['A', 'B'])
	assert.equal(created.id, 'POLL1')

	throwsCode(
		() => polls.registerPoll({ id: ' ', chatId: '120363@g.us', name: 'Q?', options: ['A', 'B'] }),
		'messages/invalid-poll'
	)
	throwsCode(
		() => polls.registerPoll({ id: 'P2', chatId: '120363@g.us', name: 'Q?', options: ['A', ' '] }),
		'messages/invalid-poll'
	)
	assert.ok(polls.registerPoll({ id: 'P3', chatId: '120363@g.us', name: 'Q?', options: ['A', 'B'] }))
})

// ---- HB-1018 add. 37/54: signal identifiers -------------------------------------------

test('HB-1018 add. 37: C1/bidi/zero-width signal identifiers are refused', async () => {
	const provider = new EngineSignalProvider(new InMemorySignalStore())
	for (const bad of [`120363${C1}@g.us`, `120363${BIDI}@g.us`, `120363${ZW}@g.us`]) {
		await rejectsCode(() => provider.createGroupSession(bad), 'signal/invalid-group-id')
	}

	assert.ok(await provider.createGroupSession('120363@g.us'))

	const store = new InMemorySignalStore()
	const sessionJson = await genuineSessionText()
	await rejectsCode(() => store.saveSession(`628111${C1}@s.whatsapp.net`, sessionJson), 'signal/invalid-record')
	await rejectsCode(() => store.saveSession(`628111${BIDI}@s.whatsapp.net`, sessionJson), 'signal/invalid-record')
	await store.saveSession('628111@s.whatsapp.net', sessionJson)

	await rejectsCode(() => provider.ownPreKeyBundle({ oneTimeCount: 1, reusePeerId: `628111${C1}@s.whatsapp.net` }), 'signal/invalid-argument')
})

test('HB-1018 add. 54: lone-surrogate signal identifiers are refused, valid pairs pass', async () => {
	const provider = new EngineSignalProvider(new InMemorySignalStore())
	await rejectsCode(() => provider.createGroupSession(`120363${LONE}@g.us`), 'signal/invalid-group-id')
	const store = new InMemorySignalStore()
	const genuine = await genuineSessionText()
	await rejectsCode(() => store.saveSession(`628111${LONE}@s.whatsapp.net`, genuine), 'signal/invalid-record')
	// Control: a clean address saves the genuine record.
	await store.saveSession('628111@s.whatsapp.net', genuine)
})

// ---- HB-1018 add. 38/55: shared focus-4 predicate --------------------------------------

test('HB-1018 add. 38: isCleanIdentifier refuses C1/bidi/zero-width', () => {
	for (const bad of [`628111${C1}@s.whatsapp.net`, `628111${BIDI}@s.whatsapp.net`, `628111${ZW}@s.whatsapp.net`, `628111\u0082066@s.whatsapp.net`]) {
		assert.equal(isCleanIdentifier(bad), false, JSON.stringify(bad))
	}

	assert.equal(isCleanIdentifier('628111@s.whatsapp.net'), true)
	assert.equal(isCleanIdentifier('628111\u0007@s.whatsapp.net'), false)
})

test('HB-1018 add. 55: isCleanIdentifier refuses lone surrogates', () => {
	assert.equal(isCleanIdentifier(`628111${LONE}@s.whatsapp.net`), false)
	assert.equal(isCleanIdentifier('628111😀@s.whatsapp.net'), true)
})

// ---- HB-1018 add. 39: media ----------------------------------------------------------------

test('HB-1018 add. 39: C1/bidi/zero-width media locators and previews are refused', () => {
	assert.equal(isValidMediaDirectPath(`/mms/image/ab${C1}cd`), false)
	assert.equal(isValidMediaDirectPath(`/mms/image/ab${BIDI}cd`), false)
	assert.equal(isValidMediaDirectPath('/mms/image/abcd'), true)
	assert.equal(isValidMediaDownloadUrl(`https://mmg.whatsapp.net/v/ab${ZW}cd`), false)

	const inspected = inspectMediaDownload({
		imageMessage: { mediaKey: new Uint8Array(32).fill(7), directPath: '/mms/image/xyz', mimetype: `image/jpeg${BIDI}` }
	})
	assert.equal(inspected.media?.mimetype, undefined)

	throwsCode(
		() => buildSocialPreview({ text: `see ${BIDI}this`, url: 'https://example.test/page' }),
		'content/social-preview-invalid-input'
	)
	throwsCode(
		() => buildSocialPreview({ text: 'see this', url: `https://example.test/pa${ZW}ge` }),
		'content/social-preview-invalid-input'
	)
	assert.ok(buildSocialPreview({ text: 'see this', url: 'https://example.test/page' }))
})

// ---- HB-1018 add. 40: auth keys, redis prefix, creds ---------------------------------------

test('HB-1018 add. 40: C1/bidi/zero-width auth keys, redis prefixes and creds fields are refused', async () => {
	const auth = makeAuthStateFromStore(new MemoryAuthKeyValueStore())
	const sessionJson = await genuineSessionText()
	await rejectsCode(() => auth.signalStore.saveSession(`628111${C1}@s.whatsapp.net`, sessionJson), 'auth-state/invalid-record')
	await rejectsCode(() => auth.signalStore.saveSession(`628111${BIDI}@s.whatsapp.net`, sessionJson), 'auth-state/invalid-record')
	await auth.signalStore.saveSession('628111@s.whatsapp.net', sessionJson)

	const redisClient = { get: async () => null, set: async () => {}, del: async () => {}, keys: async () => [] }
	throwsCode(() => new RedisKeyValueStore(redisClient, `auth${C1}:`), 'config/invalid-redis-prefix')
	throwsCode(() => new RedisKeyValueStore(redisClient, `auth${BIDI}:`), 'config/invalid-redis-prefix')
	assert.ok(new RedisKeyValueStore(redisClient, 'auth:'))

	throwsCode(() => normalizeCredentials(rawCreds({ id: `628123${BIDI}@s.whatsapp.net` })), 'session/bad-credentials')
	throwsCode(() => normalizeCredentials({ ...rawCreds(undefined), pairingCode: `ABCD${ZW}123` }), 'session/bad-credentials')
	throwsCode(
		() => normalizeCredentials(rawCreds({ id: '628123@s.whatsapp.net', name: `A${C1}B${BIDI}` })),
		'session/bad-credentials'
	)
})

// ---- HB-1018 add. 41: external-ad / rich-menu / status / payment / legacy -------------------

test('HB-1018 add. 41: blank/control residues in ad, menu, status, payment and legacy surfaces are refused', () => {
	throwsCode(() => buildExternalAdReplyContext({ title: `Sale${BIDI}\u0001`, sourceUrl: 'https://example.test' }), 'content/invalid-external-ad-reply')
	throwsCode(() => buildExternalAdReplyContext({ title: 'Sale', thumbnailUrl: `https://example.test/a${ZW}b${C1}` }), 'content/invalid-external-ad-reply')
	assert.ok(buildExternalAdReplyContext({ title: 'Big Sale', sourceUrl: 'https://example.test' }))

	throwsCode(() => buildRichMenu({ body: { title: '   ', buttons: ['A'] } }), 'content/rich-menu-invalid-spec')
	throwsCode(() => buildRichMenu({ body: { title: 'Menu', buttons: [`Go${C1}`] } }), 'content/rich-menu-invalid-spec')
	assert.ok(buildRichMenu({ body: { title: 'Menu', buttons: ['Go'] } }))

	throwsCode(
		() => buildStatusViewReceiptNode({ id: ' ', author: '628111@s.whatsapp.net' }),
		'status-interactions/invalid-input'
	)
	throwsCode(
		() => buildStatusViewReceiptNode({ id: `M\u00011`, author: '628111@s.whatsapp.net' }),
		'status-interactions/invalid-input'
	)
	assert.ok(buildStatusViewReceiptNode({ id: 'M1', author: '628111@s.whatsapp.net' }))

	const reminder = {
		referenceId: 'invoice-7',
		amount: { currencyCode: 'IDR', amount1000: 150000 },
		frequency: 'weekly',
		recipient: '628111@s.whatsapp.net',
		dueAt: 1735689600 // epoch seconds; HB-974 add. 46 ceiling domain (batch 3.0.24)
	}
	throwsCode(() => buildPaymentReminder({ ...reminder, referenceId: ' ' }), 'payment/invalid-reminder')
	throwsCode(() => buildPaymentReminder({ ...reminder, note: `pay${BIDI}now` }), 'payment/invalid-reminder')
	assert.ok(buildPaymentReminder(reminder))

	const legacy = (buttonId, displayText) => ({
		buttons: { contentText: 'Pick', buttons: [{ buttonId, displayText }] }
	})
	throwsCode(() => convertLegacyInteractive(legacy(`b${BIDI}1`, 'Yes')), 'content/legacy-interactive-invalid')
	throwsCode(() => convertLegacyInteractive(legacy('b1', `Ye${C1}s`)), 'content/legacy-interactive-invalid')
	assert.ok(convertLegacyInteractive(legacy('b1', 'Yes please')))
})

// ---- HB-1018 add. 43: resolveOutboundAddress --------------------------------------------------

test('HB-1018 add. 43: C1/bidi/zero-width outbound fields are refused instead of bypassing the PN-only rule', () => {
	const lid = '123456789@lid'
	throwsCode(
		() => resolveOutboundAddress({ address: lid, contentKind: `interactive${ZW}` }),
		'identity/invalid-outbound-input'
	)
	throwsCode(
		() => resolveOutboundAddress({ address: lid, contentKind: 'interactive', alternateAddress: `628111${ZW}@s.whatsapp.net` }),
		'identity/invalid-outbound-input'
	)
	throwsCode(
		() => resolveOutboundAddress({ address: `628111${C1}@s.whatsapp.net`, contentKind: 'text' }),
		'identity/invalid-outbound-input'
	)
	const held = resolveOutboundAddress({ address: lid, contentKind: 'interactive' })
	assert.equal(held.held, true)
})

// ---- HB-1018 add. 44/48: status-store keys and guards ------------------------------------------

test('HB-1018 add. 44: NUL-bearing status author/id cannot collide into one slot', () => {
	const store = makeStatusStore()
	const content = { text: 'hi' }
	throwsCode(() => store.saveStatus({ id: 'c', author: 'a\u0000b', timestamp: 1, content }), 'runtime/status-invalid-entry')
	throwsCode(() => store.saveStatus({ id: 'b\u0000c', author: 'a', timestamp: 1, content }), 'runtime/status-invalid-entry')
	assert.ok(store.saveStatus({ id: 'c', author: '628111@s.whatsapp.net', timestamp: 1, content }))
	assert.ok(store.saveStatus({ id: 'c2', author: '628111@s.whatsapp.net', timestamp: 1, content }))
	assert.equal(store.size, 2)
	assert.equal(
		extractStatusEntry({ chatId: 'status@broadcast', id: 'c', from: 'a\u0000b', timestamp: 1, content }),
		undefined
	)
})

test('HB-1018 add. 48: C1/bidi/zero-width status id/author are refused on both paths', () => {
	const store = makeStatusStore()
	const content = { text: 'hi' }
	throwsCode(() => store.saveStatus({ id: `M${BIDI}1`, author: '628111@s.whatsapp.net', timestamp: 1, content }), 'runtime/status-invalid-entry')
	throwsCode(() => store.saveStatus({ id: 'M1', author: `628111${C1}@s.whatsapp.net`, timestamp: 1, content }), 'runtime/status-invalid-entry')
	assert.equal(
		extractStatusEntry({ chatId: 'status@broadcast', id: `M${ZW}1`, from: '628111@s.whatsapp.net', timestamp: 1, content }),
		undefined
	)
	assert.equal(
		extractStatusEntry({ chatId: 'status@broadcast', id: 'M1', from: `628111\u0082066@s.whatsapp.net`, timestamp: 1, content }),
		undefined
	)
	assert.ok(store.saveStatus({ id: 'M1', author: '628111@s.whatsapp.net', timestamp: 1, content }))
})

// ---- messages rig (add. 45/46/49/50/51) --------------------------------------------------------

const SELF = '628111@s.whatsapp.net'
const PEER = '628222@s.whatsapp.net'
const GROUP = '120363333@g.us'
const plainBytes = buildOutgoing({ text: 'hello' }).protoBytes
const encNode = (attrs) => ({
	tag: 'message',
	attrs,
	content: [{ tag: 'enc', attrs: { v: '2', type: typeof attrs.from === 'string' && attrs.from.endsWith('@g.us') ? 'skmsg' : 'msg' }, content: new Uint8Array([1, 2, 3]) }]
})

const makeService = (identityOver = {}) => {
	const bus = new TypedBus()
	const handlers = {}
	const sent = []
	const upserts = []
	const calls = { decrypt: 0 }
	const signal = {
		encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([1]) }),
		encryptForGroup: async () => new Uint8Array([1]),
		createGroupSession: async () => ({ distributionMessage: new Uint8Array([1]), keyId: 1 }),
		processPeerBundle: async () => {},
		decryptFromPeer: async () => {
			calls.decrypt += 1
			return plainBytes
		},
		decryptFromGroup: async () => {
			calls.decrypt += 1
			return plainBytes
		},
		processGroupDistribution: async () => {},
		resetPeer: async () => {},
		ownPreKeyBundle: async () => ({
			signedPreKey: { keyId: 7, keyPair: { publicKey: new Uint8Array(32).fill(2) }, signature: new Uint8Array(64).fill(3) },
			preKeys: [{ keyId: 9, keyPair: { publicKey: new Uint8Array(32).fill(4) } }]
		}),
		identityKeyPair: async () => ({ publicKey: new Uint8Array(32).fill(5) }),
		registrationId: async () => 42,
		peerSessionInfo: async () => undefined
	}
	const store = {
		upsert: async (chatId, message) => {
			upserts.push({ chatId, message })
		},
		get: async () => undefined,
		getInbound: async () => undefined
	}
	const port = {
		onNode: (tag, fn) => {
			handlers[tag] = fn
			return () => {}
		},
		creds: () => ({ me: { id: SELF } }),
		sendNode: async (node) => {
			sent.push(node)
		},
		identity: { pnFor: () => undefined, lidFor: () => undefined, linkAltClaim: () => false, ...identityOver },
		signal
	}
	const svc = new MessagesService(port, bus, { sleep: () => Promise.resolve(), store })
	svc.start()
	return { svc, bus, handlers, sent, calls, upserts }
}

test('HB-1018 add. 45: C1/bidi/zero-width receive identifiers never reach decrypt or commit', async () => {
	for (const attrs of [
		{ from: PEER, id: `M${BIDI}1` },
		{ from: PEER, id: `M${ZW}1` },
		{ from: PEER, id: `M${C1}1` },
		{ from: `628222${ZW}@s.whatsapp.net`, id: 'M1' }
	]) {
		const env = makeService()
		env.handlers['message'](encNode(attrs))
		await tick()
		assert.equal(env.upserts.length, 0, JSON.stringify(attrs))
		assert.equal(env.calls.decrypt, 0, JSON.stringify(attrs))
		env.svc.dispose()
	}

	const env = makeService()
	env.handlers['message'](encNode({ from: PEER, id: 'M1' }))
	await tick()
	assert.equal(env.upserts.length, 1)
	env.svc.dispose()

	// pdo-resend: a C0 target id and bidi JIDs are refused at its boundary.
	throwsCode(() => buildPdoResendKeys({ targetId: 'M\u00011' }), 'pdo-resend/invalid-input')
	throwsCode(() => buildPdoResendKeys({ targetId: 'M1', targetRemoteJid: `628111${BIDI}@s.whatsapp.net` }), 'pdo-resend/invalid-input')
})

test('HB-1018 add. 46: C1/bidi/zero-width send identifiers are refused at every send guard', async () => {
	const env = makeService()
	await rejectsCode(() => env.svc.send(PEER, { text: 'hi' }, { messageId: `M${BIDI}1` }), 'messages/invalid-input')
	await rejectsCode(
		() => env.svc.send(GROUP, { text: 'hi' }, { groupMembers: [`628333${ZW}@s.whatsapp.net`] }),
		'messages/invalid-input'
	)
	assert.equal(env.sent.length, 0)
	env.svc.dispose()

	throwsCode(() => validateBroadcastJidList([`123${C1}@broadcast`]), 'service/broadcast-invalid-list')
	throwsCode(
		() => validateKeepMessageKey({ chat: '628111@s.whatsapp.net', id: `M${BIDI}1` }),
		'service/keep-in-chat-invalid-key'
	)

	throwsCode(
		() => buildScheduledMsgMetaNode({ id: 'S1', chatId: `628111${BIDI}@s.whatsapp.net`, sendAtSeconds: 1 }),
		'scheduled/invalid-input'
	)
	assert.ok(buildScheduledMsgMetaNode({ id: 'S1', chatId: PEER, sendAtSeconds: 1 }))

	const queue = new SendQueue(async () => 'sent')
	await rejectsCode(() => queue.send(`628111${BIDI}@s.whatsapp.net`, { text: 'hi' }), 'runtime/send-queue-invalid-entry')
	assert.equal(await queue.send(PEER, { text: 'hi' }), 'sent')
	queue.dispose()
})

test('HB-1018 add. 49: C1/bidi/zero-width display fields on receive are dropped', async () => {
	const env = makeService()
	env.handlers['message'](encNode({ from: PEER, id: 'M1', username: `ab${BIDI}cd` }))
	await tick()
	assert.equal(env.upserts.length, 1)
	assert.equal(env.upserts[0].message.remoteJidUsername, undefined)
	env.svc.dispose()

	const env2 = makeService()
	env2.handlers['message'](encNode({ from: GROUP, id: 'M1', participant: PEER, participant_username: `ab${C1}cd` }))
	await tick()
	assert.equal(env2.upserts[0].message.participantUsername, undefined)
	env2.svc.dispose()

	const env3 = makeService()
	const notices = []
	env3.bus.on('messages.view-once-unavailable', (payload) => notices.push(payload))
	env3.handlers['notification']({ tag: 'notification', attrs: { type: 'view_once_unavailable_fanout', from: PEER, id: 'M1', pushName: `ab${ZW}cd` } })
	await tick()
	assert.equal(notices[0]?.pushName, undefined)
	env3.svc.dispose()

	const env4 = makeService()
	const media = []
	env4.bus.on('messages.media-update', (payload) => media.push(payload))
	env4.handlers['receipt']({ tag: 'receipt', attrs: { type: 'mediaretry', from: PEER, id: 'MR1' }, content: [{ tag: 'rmr', attrs: { reason: `go${BIDI}ne` } }] })
	await tick()
	assert.equal(media[0]?.updates?.[0]?.reason, undefined)
	env4.svc.dispose()
})

test('HB-1018 add. 50: dedup keys do not collide across a | inside a component', async () => {
	// The colliding sender form arrives through the identity map:
	// pnFor maps the second participant onto a form whose joined
	// key would alias the first message's (chat, sender, id) key.
	const env = makeService({
		pnFor: (sender) => (sender === '628444@s.whatsapp.net' ? '628333@s.whatsapp.net|in|x' : undefined)
	})
	env.handlers['message'](encNode({ from: GROUP, participant: '628444@s.whatsapp.net', id: 'y' }))
	await tick()
	env.handlers['message'](encNode({ from: GROUP, participant: '628333@s.whatsapp.net', id: 'x|in|y' }))
	await tick()
	assert.equal(env.upserts.length, 2)
	assert.equal(env.calls.decrypt, 2)
	env.svc.dispose()
})

test('HB-1018 add. 51: outbound dedup and pdo signatures do not collide across |', async () => {
	const env = makeService({
		pnFor: (sender) => (sender === '628444@s.whatsapp.net' ? `${SELF}|out|x` : undefined)
	})
	await env.svc.send(GROUP, { text: 'hi' }, { messageId: 'x|in|y', groupMembers: ['628333@s.whatsapp.net'] })
	const before = env.upserts.length
	env.handlers['message'](encNode({ from: GROUP, participant: '628444@s.whatsapp.net', id: 'y' }))
	await tick()
	assert.equal(env.upserts.length - before, 1)
	env.svc.dispose()

	// The id is the remaining component that may carry the
	// separator: signatures must stay distinct across it.
	const keys = buildPdoResendKeys({
		targetId: 'M|1',
		targetRemoteJid: GROUP,
		targetParticipant: PEER,
		altRemoteJid: PEER,
		altParticipant: SELF,
		targetFromMe: true
	})
	assert.equal(keys.length, 4)
	assert.ok(keys.some((key) => key.remoteJid === PEER && key.participant === SELF))
	assert.equal(new Set(keys.map((key) => `${key.remoteJid} ${key.participant ?? ''} ${key.id}`)).size, 4)
})

// ---- HB-1018 add. 47: sticker/sound/status identifiers ------------------------------------------

test('HB-1018 add. 47: C1/bidi/zero-width sticker mentions and channel ids are refused', async () => {
	// HB-957 addendum 2: answer the SHA-256 of received bytes.
	const upload = async (bytes) => ({
		url: 'https://mmg.whatsapp.net/v/sticker',
		fileSha256: new Uint8Array(createHash('sha256').update(bytes).digest()),
		// Batch 3.0.25 amendment (item 76): real enc hash.
		fileEncSha256: computeMediaEncSha256(new Uint8Array(32).fill(3), 'sticker', bytes),
		mediaKey: new Uint8Array(32).fill(3),
		directPath: '/v/sticker',
		fileLength: 100
	})
	await rejectsCode(
		() => buildSticker(upload, vp8lWebP(), { mentions: [`628111${C1}@s.whatsapp.net`] }),
		'service/invalid-request'
	)
	const built = await buildSticker(upload, vp8lWebP(), { mentions: ['628111@s.whatsapp.net'] })
	assert.deepEqual(built.sticker.mentions, ['628111@s.whatsapp.net'])

	throwsCode(() => buildChannelSticker({ stickerRef: 'ref-1', channelId: `120363${BIDI}@newsletter` }), 'content/sticker-invalid-input')
})

// ---- HB-1018 add. 52: quiz / newsletter vote / builder --------------------------------------------

test('HB-1018 add. 52: blank/C1/bidi quiz, newsletter-vote and builder identifiers are refused', async () => {
	throwsCode(() => buildQuizPoll({ name: ' ', values: ['A', 'B'] }), 'runtime/quiz-invalid-input')
	throwsCode(() => buildQuizPoll({ name: 'Q?', values: ['A', ' '] }), 'runtime/quiz-invalid-input')
	throwsCode(() => buildQuizPoll({ name: `Q${C1}?`, values: ['A', 'B'] }), 'runtime/quiz-invalid-input')
	assert.ok(buildQuizPoll({ name: 'Q?', values: ['A', 'B'] }))

	const votes = []
	const voter = new NewsletterVotePoll(async (vote) => {
		votes.push(vote)
		return { acknowledged: true }
	})
	await rejectsCode(
		() => voter.vote('120363@newsletter', { id: `M${C1}${BIDI}1`, options: ['A'] }),
		'runtime/newsletter-vote-invalid-input'
	)
	assert.equal(votes.length, 0)
	await voter.vote('120363@newsletter', { id: 'M1', options: ['A'] })
	assert.equal(votes.length, 1)

	throwsCode(() => new ButtonBuilder().addReply('Yes', `b${BIDI}1`), 'content/builder-invalid-input')
	throwsCode(() => new ButtonBuilder().addReply(`Ye${C1}s`, 'b1'), 'content/builder-invalid-input')
	assert.ok(new ButtonBuilder().setBody('Pick').addReply('Yes please', 'b1').build())
})

// ---- HB-1018 add. 53: QR ref / supplyChallenge / expiresAt ------------------------------------------

test('HB-1018 add. 53: C1/bidi/zero-width challenges and non-finite expiresAt are refused', async () => {
	const client = createClient({ url: 'ws://127.0.0.1:1', reconnect: { enabled: false } })
	try {
		// The value/expiry guards run before the state check, so an idle
		// client still names the bad challenge, not the state.
		throwsCode(() => client.supplyChallenge({ kind: 'qr', value: `chal${BIDI}1${ZW}` }), 'session/bad-challenge')
		throwsCode(() => client.supplyChallenge({ kind: 'qr', value: 'chal1', expiresAt: NaN }), 'session/bad-challenge')
		throwsCode(() => client.supplyChallenge({ kind: 'qr', value: 'chal1', expiresAt: Infinity }), 'session/bad-challenge')
		throwsCode(() => client.supplyChallenge({ kind: 'qr', value: 'chal1', expiresAt: 1800000000000 }), 'session/bad-challenge-state')
	} finally {
		await client.end()
	}
})

test('fix320-g4: no unhandled rejections leaked', async () => {
	await tick()
	assert.equal(unhandled, 0)
})
