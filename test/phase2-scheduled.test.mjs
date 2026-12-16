// Phase 2 tests for D-1481-B (scheduled messages) and D-1481-C
// (newsletter status sender).
//
// Catalog-first (invariant D): the entries and golden vectors live in
// spec/catalog-fragments/p2-scheduled.md, written before the modules.
// Honesty note (same as the fragment): the recorded facts are the
// surface names, AES-256-GCM with a 32-byte reveal key, the caps
// (30/chat, 1 media), the windows (600 s..14 d chat, 600 s..30 d
// newsletter) and NACK 419. The exact wire stanza shapes are NOT
// recorded, so the modules build validated LOCAL surfaces and these
// tests prove the local contracts — crypto round-trip, window/cap
// enforcement, structured NACK translation, node shapes, ack parsing
// — never a server wire claim.

import assert from 'node:assert/strict'
import test from 'node:test'

import { encodeNode } from '../dist/esm/kernel/codec/index.js'
import { KernelError } from '../dist/esm/kernel/errors.js'
import {
	REVEAL_KEY_LENGTH,
	SCHEDULED_CHAT_MAX_DELAY_SECONDS,
	SCHEDULED_MAX_MEDIA_ATTACHMENTS,
	SCHEDULED_MIN_DELAY_SECONDS,
	SCHEDULED_NACK_CODE,
	SCHEDULED_NEWSLETTER_MAX_DELAY_SECONDS,
	SCHEDULED_PER_CHAT_CAP,
	ScheduledMessageRegistry,
	buildConditionalRevealMessage,
	buildScheduledMsgMetaNode,
	buildUnscheduleProtocolMessage,
	countScheduledMedia,
	decodeScheduledMessage,
	decryptWithRevealKey,
	encodeScheduledMessage,
	encryptWithRevealKey,
	generateRevealKey,
	isScheduledNack419,
	scheduledErrorFromNack,
	scheduledTargetKindOf,
	validateScheduleWindow
} from '../dist/esm/services/scheduled.js'
import {
	buildNewsletterStatusNode,
	buildNewsletterStatusReactionNode,
	buildNewsletterStatusRevokeNode,
	makeNewsletterStatusSender,
	parseNewsletterStatusAck
} from '../dist/esm/services/newsletter-status.js'

const isCode = (code) => (err) => err instanceof KernelError && err.code === code

const NOW = 1_700_000_000
const CHAT = '628111@s.whatsapp.net'
const GROUP = '120363001@g.us'
const NEWSLETTER = '120363000@newsletter'
const KEY = Uint8Array.from({ length: 32 }, (_, i) => i)
const IV = Uint8Array.from({ length: 12 }, (_, i) => i)
const WRONG_KEY = Uint8Array.from({ length: 32 }, (_, i) => 0xff - i)

const media = (over = {}) => ({
	url: 'https://mmg.whatsapp.net/m/abc',
	mimetype: 'image/jpeg',
	fileSha256: new Uint8Array(32).fill(0x11),
	// HB-1018 addendum 86: encodable media carries a mediaKey
	// (or the plaintext hash pair).
	mediaKey: new Uint8Array(32).fill(0x22),
	...over
})

// ---- recorded constants -------------------------------------------------------

test('recorded limits are exposed as constants with the recon values', () => {
	assert.equal(REVEAL_KEY_LENGTH, 32)
	assert.equal(SCHEDULED_PER_CHAT_CAP, 30)
	assert.equal(SCHEDULED_MAX_MEDIA_ATTACHMENTS, 1)
	assert.equal(SCHEDULED_MIN_DELAY_SECONDS, 600)
	assert.equal(SCHEDULED_CHAT_MAX_DELAY_SECONDS, 14 * 24 * 60 * 60)
	assert.equal(SCHEDULED_NEWSLETTER_MAX_DELAY_SECONDS, 30 * 24 * 60 * 60)
	assert.equal(SCHEDULED_NACK_CODE, 419)
})

// ---- reveal-key encryption ------------------------------------------------------

const REVEAL_GOLDEN = '000102030405060708090a0b2d63b26ca489ef6fe833f5feda882122a4621e86b89d2bd25c3ca84aaf27'

test('reveal-key golden vector: fixed key/IV encrypt to the catalogued bytes', () => {
	const encrypted = encryptWithRevealKey(new TextEncoder().encode('jadwal-terbuka'), KEY, { iv: IV })
	assert.equal(Buffer.from(encrypted).toString('hex'), REVEAL_GOLDEN)
	assert.deepEqual(decryptWithRevealKey(encrypted, KEY), new TextEncoder().encode('jadwal-terbuka'))
})

test('reveal-key round-trip with a generated key and random IV', () => {
	const key = generateRevealKey()
	assert.equal(key.length, 32)
	const plaintext = new TextEncoder().encode('isi rahasia terjadwal')
	const a = encryptWithRevealKey(plaintext, key)
	const b = encryptWithRevealKey(plaintext, key)
	assert.notDeepEqual(a, b, 'random IVs must make two encryptions differ')
	assert.deepEqual(decryptWithRevealKey(a, key), plaintext)
	assert.deepEqual(decryptWithRevealKey(b, key), plaintext)
})

test('reveal-key rejects bad keys, bad IVs and empty plaintext structurally', () => {
	assert.throws(() => encryptWithRevealKey(new Uint8Array([1]), new Uint8Array(31)), isCode('scheduled/reveal-key-invalid'))
	assert.throws(() => encryptWithRevealKey(new Uint8Array([1]), 'key'), isCode('scheduled/reveal-key-invalid'))
	assert.throws(() => encryptWithRevealKey(new Uint8Array(0), KEY), isCode('scheduled/invalid-input'))
	assert.throws(() => encryptWithRevealKey(new Uint8Array([1]), KEY, { iv: new Uint8Array(11) }), isCode('scheduled/reveal-iv-invalid'))
	assert.throws(() => decryptWithRevealKey(new Uint8Array([1, 2, 3]), KEY), isCode('scheduled/reveal-decrypt-failed'))
})

test('reveal-key decryption fails structurally on a wrong key or tampered bytes', () => {
	const encrypted = encryptWithRevealKey(new TextEncoder().encode('jadwal-terbuka'), KEY, { iv: IV })
	assert.throws(() => decryptWithRevealKey(encrypted, WRONG_KEY), isCode('scheduled/reveal-decrypt-failed'))
	const tampered = new Uint8Array(encrypted)
	tampered[20] = (tampered[20] ?? 0) ^ 0x01
	assert.throws(() => decryptWithRevealKey(tampered, KEY), isCode('scheduled/reveal-decrypt-failed'))
})

// ---- window validation -------------------------------------------------------------

test('window: chat accepts 600 s and 14 days, rejects outside structurally', () => {
	assert.deepEqual(validateScheduleWindow(CHAT, NOW + 600, NOW), {
		targetKind: 'chat',
		delaySeconds: 600,
		maxDelaySeconds: SCHEDULED_CHAT_MAX_DELAY_SECONDS
	})
	assert.equal(validateScheduleWindow(GROUP, NOW + SCHEDULED_CHAT_MAX_DELAY_SECONDS, NOW).delaySeconds, SCHEDULED_CHAT_MAX_DELAY_SECONDS)
	assert.throws(() => validateScheduleWindow(CHAT, NOW + 599, NOW), isCode('scheduled/invalid-window'))
	assert.throws(() => validateScheduleWindow(CHAT, NOW + SCHEDULED_CHAT_MAX_DELAY_SECONDS + 1, NOW), isCode('scheduled/invalid-window'))
	assert.throws(() => validateScheduleWindow(CHAT, NOW - 1, NOW), isCode('scheduled/invalid-window'))
})

test('window: newsletter accepts up to 30 days where a chat is rejected', () => {
	const twentyDays = 20 * 24 * 60 * 60
	assert.equal(validateScheduleWindow(NEWSLETTER, NOW + twentyDays, NOW).targetKind, 'newsletter')
	assert.equal(validateScheduleWindow(NEWSLETTER, NOW + SCHEDULED_NEWSLETTER_MAX_DELAY_SECONDS, NOW).delaySeconds, SCHEDULED_NEWSLETTER_MAX_DELAY_SECONDS)
	assert.throws(() => validateScheduleWindow(NEWSLETTER, NOW + SCHEDULED_NEWSLETTER_MAX_DELAY_SECONDS + 1, NOW), isCode('scheduled/invalid-window'))
	assert.throws(() => validateScheduleWindow(CHAT, NOW + twentyDays, NOW), isCode('scheduled/invalid-window'))
})

test('window: bad targets and bad times are structured errors', () => {
	assert.equal(scheduledTargetKindOf(NEWSLETTER), 'newsletter')
	assert.equal(scheduledTargetKindOf(CHAT), 'chat')
	assert.throws(() => scheduledTargetKindOf('status@broadcast'), isCode('scheduled/invalid-target'))
	assert.throws(() => validateScheduleWindow('', NOW + 600, NOW), isCode('scheduled/invalid-input'))
	assert.throws(() => validateScheduleWindow(CHAT, Number.NaN, NOW), isCode('scheduled/invalid-input'))
	assert.throws(() => validateScheduleWindow(CHAT, NOW + 600.5, NOW), isCode('scheduled/invalid-input'))
})

// ---- media counting --------------------------------------------------------------------

test('media count: single media = 1, album counts items, others = 0', () => {
	assert.equal(countScheduledMedia({ text: 'halo' }), 0)
	assert.equal(countScheduledMedia({ image: media() }), 1)
	assert.equal(countScheduledMedia({ album: { items: [{ image: media() }, { image: media() }] } }), 2)
	assert.equal(countScheduledMedia({ album: { expectedImageCount: 2, expectedVideoCount: 1 } }), 3)
	assert.equal(countScheduledMedia({ product: { productId: 'P1', title: 'Kopi', image: media() } }), 1)
	assert.equal(countScheduledMedia({ product: { productId: 'P1', title: 'Kopi' } }), 0)
})

// ---- envelope encode/decode --------------------------------------------------------------

const ENVELOPE_GOLDEN =
	'0a1536323831313140732e77686174736170702e6e65741090fecfaa061a27000102030405060708090a0b4d0b827eb78fa37ffa20fb1becfff0a81c091eb12ae0b65b3b9564'

test('envelope golden vector matches the catalogued bytes and decodes back', () => {
	const envelope = encodeScheduledMessage({ chatId: CHAT, content: { text: 'Terjadwal' }, sendAtSeconds: NOW + 3600, nowSeconds: NOW, iv: IV }, KEY)
	assert.equal(Buffer.from(envelope.bytes).toString('hex'), ENVELOPE_GOLDEN)
	const decoded = decodeScheduledMessage(envelope.bytes, KEY)
	assert.equal(decoded.chatId, CHAT)
	assert.equal(decoded.sendAtSeconds, NOW + 3600)
	assert.deepEqual(decoded.content, { text: 'Terjadwal' })
})

test('envelope round-trips media content and a caller id; wrong key fails structurally', () => {
	const envelope = encodeScheduledMessage(
		{ chatId: NEWSLETTER, content: { image: media({ caption: 'Besok' }) }, sendAtSeconds: NOW + 86_400, nowSeconds: NOW, id: 'sched-fixed-1' },
		KEY
	)
	const decoded = decodeScheduledMessage(envelope.bytes, KEY)
	assert.equal(decoded.id, 'sched-fixed-1')
	assert.equal(decoded.content.image.caption, 'Besok')
	assert.throws(() => decodeScheduledMessage(envelope.bytes, WRONG_KEY), isCode('scheduled/reveal-decrypt-failed'))
	assert.throws(() => decodeScheduledMessage(new Uint8Array([0xff, 0xff]), KEY), isCode('scheduled/invalid-envelope'))
	assert.throws(() => decodeScheduledMessage('nope', KEY), isCode('scheduled/invalid-envelope'))
})

test('encode enforces the window and the 1-media cap before encrypting', () => {
	assert.throws(
		() => encodeScheduledMessage({ chatId: CHAT, content: { text: 'x' }, sendAtSeconds: NOW + 60, nowSeconds: NOW }, KEY),
		isCode('scheduled/invalid-window')
	)
	assert.throws(
		() =>
			encodeScheduledMessage(
				{ chatId: CHAT, content: { album: { items: [{ image: media() }, { video: media({ mimetype: 'video/mp4' }) }] } }, sendAtSeconds: NOW + 3600, nowSeconds: NOW },
				KEY
			),
		isCode('scheduled/too-many-media')
	)
	// Exactly one media attachment is allowed.
	const ok = encodeScheduledMessage({ chatId: CHAT, content: { image: media() }, sendAtSeconds: NOW + 3600, nowSeconds: NOW }, KEY)
	assert.equal(decodeScheduledMessage(ok.bytes, KEY).content.image.url, media().url)
})

// ---- conditional reveal ---------------------------------------------------------------------

test('conditional reveal: content opens only with the returned reveal key', () => {
	const built = buildConditionalRevealMessage({ chatId: CHAT, content: { text: 'Rahasia besok' }, sendAtSeconds: NOW + 7200, nowSeconds: NOW })
	assert.equal(built.revealKey.length, 32)
	// The key is never embedded in the envelope bytes.
	assert.equal(Buffer.from(built.envelope.bytes).includes(Buffer.from(built.revealKey)), false)
	assert.deepEqual(decodeScheduledMessage(built.envelope.bytes, built.revealKey).content, { text: 'Rahasia besok' })
	assert.throws(() => decodeScheduledMessage(built.envelope.bytes, generateRevealKey()), isCode('scheduled/reveal-decrypt-failed'))
	assert.throws(
		() => buildConditionalRevealMessage({ chatId: CHAT, content: { text: 'x' }, sendAtSeconds: NOW + 7200, nowSeconds: NOW }, new Uint8Array(16)),
		isCode('scheduled/reveal-key-invalid')
	)
})

// ---- meta node + unschedule --------------------------------------------------------------------

test('meta node carries id, target and send time; unschedule descriptor is validated', () => {
	const node = buildScheduledMsgMetaNode({ id: 'sched-1', chatId: CHAT, sendAtSeconds: NOW + 3600 })
	assert.deepEqual(node, { tag: 'scheduled', attrs: { id: 'sched-1', to: CHAT, send_at: String(NOW + 3600) }, content: [] })
	assert.throws(() => buildScheduledMsgMetaNode({ id: '', chatId: CHAT, sendAtSeconds: 1 }), isCode('scheduled/invalid-input'))

	assert.deepEqual(buildUnscheduleProtocolMessage({ chatId: CHAT, scheduledId: 'sched-1' }), {
		kind: 'unschedule',
		chatId: CHAT,
		scheduledId: 'sched-1'
	})
	assert.throws(() => buildUnscheduleProtocolMessage({ chatId: CHAT, scheduledId: '' }), isCode('scheduled/invalid-input'))
})

// ---- NACK 419 --------------------------------------------------------------------------------------

test('NACK: stanza error code 419 becomes the structured recorded error', () => {
	const nack = { tag: 'message', attrs: { type: 'error' }, content: [{ tag: 'error', attrs: { code: '419', text: 'scheduled rejected' } }] }
	const err = scheduledErrorFromNack(nack)
	assert.equal(err.code, 'scheduled/nack-419')
	assert.equal(err.context.stanzaCode, '419')
	assert.equal(isScheduledNack419(err), true)
})

test('NACK: other codes stay generic; a non-error stanza is not a NACK', () => {
	const other = { tag: 'message', attrs: {}, content: [{ tag: 'error', attrs: { code: '404', text: 'not found' } }] }
	const err = scheduledErrorFromNack(other)
	assert.equal(err.code, 'scheduled/nack')
	assert.equal(isScheduledNack419(err), false)
	assert.equal(scheduledErrorFromNack({ tag: 'message', attrs: {}, content: [] }).code, 'scheduled/invalid-nack')
	assert.equal(scheduledErrorFromNack(null).code, 'scheduled/invalid-nack')
	assert.equal(isScheduledNack419(new Error('x')), false)
})

// ---- registry cap -------------------------------------------------------------------------------------

test('registry enforces the recorded cap of 30 per chat, per instance', () => {
	const registry = new ScheduledMessageRegistry()
	for (let i = 0; i < SCHEDULED_PER_CHAT_CAP; i++) {
		registry.add({ chatId: CHAT, content: { text: `pesan ${i}` }, sendAtSeconds: NOW + 3600 + i, nowSeconds: NOW }, KEY)
	}

	assert.equal(registry.count(CHAT), 30)
	assert.throws(
		() => registry.add({ chatId: CHAT, content: { text: 'ke-31' }, sendAtSeconds: NOW + 7200, nowSeconds: NOW }, KEY),
		(err) => err instanceof KernelError && err.code === 'scheduled/chat-cap-exceeded' && err.context.cap === 30 && err.context.count === 30
	)
	// The cap is per chat and per instance: another chat and another registry are unaffected.
	registry.add({ chatId: GROUP, content: { text: 'grup' }, sendAtSeconds: NOW + 3600, nowSeconds: NOW }, KEY)
	assert.equal(registry.count(GROUP), 1)
	assert.equal(new ScheduledMessageRegistry().count(CHAT), 0)
	registry.dispose()
	assert.equal(registry.count(CHAT), 0)
})

test('registry cancel consumes an unschedule descriptor and frees cap room', () => {
	const registry = new ScheduledMessageRegistry()
	const entry = registry.add({ chatId: CHAT, content: { text: 'batalkan aku' }, sendAtSeconds: NOW + 3600, nowSeconds: NOW, id: 'fixed-id' }, KEY)
	assert.equal(entry.id, 'fixed-id')
	assert.throws(
		() => registry.add({ chatId: CHAT, content: { text: 'duplikat' }, sendAtSeconds: NOW + 3600, nowSeconds: NOW, id: 'fixed-id' }, KEY),
		isCode('scheduled/duplicate-id')
	)
	assert.equal(registry.cancel(buildUnscheduleProtocolMessage({ chatId: CHAT, scheduledId: 'fixed-id' })), true)
	assert.equal(registry.count(CHAT), 0)
	assert.equal(registry.cancel(buildUnscheduleProtocolMessage({ chatId: CHAT, scheduledId: 'fixed-id' })), false)
	assert.equal(registry.list(CHAT).length, 0)
})

// ---- D-1481-C: newsletter status -----------------------------------------------------------------------

class FakePort {
	constructor() {
		this.sent = []
		this.queries = []
		this.responder = null
	}

	sendNode(node) {
		this.sent.push(node)
	}

	async query(node) {
		this.queries.push(node)
		if (!this.responder) {
			throw new Error('fake port has no responder configured')
		}

		return this.responder(node)
	}

	onNode() {
		return () => {}
	}

	state() {
		return 'registered'
	}

	creds() {
		return { me: { id: '628111@s.whatsapp.net' }, registrationId: 42 }
	}

	get signal() {
		return undefined
	}

	get identity() {
		return undefined
	}
}

const STATUS_GOLDEN = '00f8041311faff85120363000ffc0a6e6577736c6574746572f801f8020bfc0e0a0c537461747573206b616e616c'

test('newsletter status node golden vector: codec encoding matches the catalogue', () => {
	const node = buildNewsletterStatusNode({ jid: NEWSLETTER, content: { text: 'Status kanal' } })
	assert.equal(node.tag, 'message')
	assert.equal(node.attrs.to, NEWSLETTER)
	assert.equal(node.content[0].tag, 'status')
	assert.equal(Buffer.from(encodeNode(node)).toString('hex'), STATUS_GOLDEN)
})

test('newsletter status builders reject non-newsletter targets and empty fields', () => {
	assert.throws(() => buildNewsletterStatusNode({ jid: CHAT, content: { text: 'x' } }), isCode('newsletter-status/invalid-jid'))
	assert.throws(() => buildNewsletterStatusNode({ jid: NEWSLETTER }), isCode('newsletter-status/invalid-input'))
	assert.throws(() => buildNewsletterStatusReactionNode({ jid: NEWSLETTER, serverId: '' }), isCode('newsletter-status/invalid-input'))
	assert.throws(() => buildNewsletterStatusRevokeNode({ jid: GROUP, serverId: '9' }), isCode('newsletter-status/invalid-jid'))
})

test('newsletter status reaction node follows the recorded tree reaction pattern', () => {
	const react = buildNewsletterStatusReactionNode({ jid: NEWSLETTER, serverId: 'srv-7', reaction: '👍' })
	assert.deepEqual(react, {
		tag: 'message',
		attrs: { to: NEWSLETTER, type: 'reaction', server_id: 'srv-7' },
		content: [{ tag: 'reaction', attrs: { code: '👍' } }]
	})
	const remove = buildNewsletterStatusReactionNode({ jid: NEWSLETTER, serverId: 'srv-7' })
	assert.deepEqual(remove.attrs, { to: NEWSLETTER, type: 'reaction', server_id: 'srv-7', edit: '7' })
	assert.deepEqual(remove.content, [{ tag: 'reaction', attrs: {} }])
})

test('newsletter status revoke node is the validated local shape', () => {
	assert.deepEqual(buildNewsletterStatusRevokeNode({ jid: NEWSLETTER, serverId: 'srv-9' }), {
		tag: 'message',
		attrs: { to: NEWSLETTER, server_id: 'srv-9' },
		content: [{ tag: 'revoke', attrs: {} }]
	})
})

test('parseNewsletterStatusAck reads ids, and turns stanza errors into structured failures', () => {
	assert.deepEqual(parseNewsletterStatusAck({ tag: 'message', attrs: { id: 'a1', server_id: 'srv-1' } }), { id: 'a1', serverId: 'srv-1' })
	assert.deepEqual(parseNewsletterStatusAck({ tag: 'ack', attrs: { server_id: 'srv-2' } }), { serverId: 'srv-2' })
	assert.throws(
		() => parseNewsletterStatusAck({ tag: 'message', attrs: {}, content: [{ tag: 'error', attrs: { code: '401', text: 'gone' } }] }),
		(err) => err instanceof KernelError && err.code === 'newsletter-status/ack-error' && err.context.stanzaCode === '401'
	)
	assert.throws(() => parseNewsletterStatusAck({ tag: 'message', attrs: {} }), isCode('newsletter-status/invalid-ack'))
	assert.throws(() => parseNewsletterStatusAck(null), isCode('newsletter-status/invalid-ack'))
})

test('sender sends status + revoke through sendNode and reaction through query with ack parsing', async () => {
	const port = new FakePort()
	port.responder = () => ({ tag: 'message', attrs: { id: 'ack-1', server_id: 'srv-7' } })
	const sender = makeNewsletterStatusSender(port)

	const statusNode = await sender.sendStatus({ jid: NEWSLETTER, content: { text: 'Status kanal' } })
	assert.equal(port.sent.length, 1)
	assert.equal(port.sent[0], statusNode)
	assert.equal(Buffer.from(encodeNode(port.sent[0])).toString('hex'), STATUS_GOLDEN)

	const ack = await sender.reactToStatus({ jid: NEWSLETTER, serverId: 'srv-7', reaction: '👍' })
	assert.deepEqual(ack, { id: 'ack-1', serverId: 'srv-7' })
	assert.equal(port.queries.length, 1)
	assert.deepEqual(port.queries[0], buildNewsletterStatusReactionNode({ jid: NEWSLETTER, serverId: 'srv-7', reaction: '👍' }))

	const revokeNode = await sender.revokeStatus({ jid: NEWSLETTER, serverId: 'srv-7' })
	assert.equal(port.sent.length, 2)
	assert.equal(port.sent[1], revokeNode)
})

test('sender surfaces a server error reply on the reaction path as a structured error', async () => {
	const port = new FakePort()
	port.responder = () => ({ tag: 'message', attrs: {}, content: [{ tag: 'error', attrs: { code: '500', text: 'boom' } }] })
	const sender = makeNewsletterStatusSender(port)
	await assert.rejects(() => sender.reactToStatus({ jid: NEWSLETTER, serverId: 'srv-7', reaction: '👍' }), isCode('iq/error'))
	assert.throws(() => makeNewsletterStatusSender(null), isCode('newsletter-status/invalid-port'))
	assert.throws(() => makeNewsletterStatusSender({}), isCode('newsletter-status/invalid-port'))
})
