// Content layer tests: every catalog shape round-trips through the v3
// encoder/decoder, the golden vectors in spec/content-catalog.md match
// the encoder byte for byte, generate/relay parity holds for the
// interactive family, and malformed inputs fail with structured
// content/* errors.

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { KernelError } from '../dist/esm/kernel/errors.js'
import { ProtoWriter } from '../dist/esm/kernel/session/proto.js'
import { assertAddressable, buildOutgoing, relayOutgoing } from '../dist/esm/services/content.js'
import {
	buildMessageProto,
	contentKindOf,
	parseMessageProto
} from '../dist/esm/services/message-proto.js'

const hex = (bytes) => Buffer.from(bytes).toString('hex')
const sha = new Uint8Array(32).fill(0x11)
const enc = new Uint8Array(32).fill(0x22)
const mkey = new Uint8Array(32).fill(0x33)
const secret = new Uint8Array(32).fill(0x42)
const media = {
	url: 'https://mmg.whatsapp.net/m/abc',
	mimetype: 'image/jpeg',
	fileSha256: sha,
	fileEncSha256: enc,
	mediaKey: mkey,
	fileLength: 1234,
	directPath: '/m/abc',
	mediaKeyTimestamp: 1700000000
}
const keyRef = { chat: '628111@s.whatsapp.net', id: 'MSGKEY1', fromMe: false, participant: '628222@s.whatsapp.net' }

const CASES = [
	['text-conversation-basic', { text: 'Halo dunia' }],
	[
		'text-extended-quoted-basic',
		{
			extendedText: {
				text: 'Balasan untukmu',
				quoted: { id: 'QMSG1', chat: '628111@s.whatsapp.net', sender: '628222@s.whatsapp.net', stub: { text: 'Pesan asal' } },
				mentions: ['628333@s.whatsapp.net']
			}
		}
	],
	['image-basic', { image: { ...media, caption: 'Foto kucing', height: 600, width: 800 } }],
	['video-basic', { video: { ...media, mimetype: 'video/mp4', caption: 'Klip pendek', seconds: 12, height: 720, width: 1280 } }],
	['video-ptv-basic', { video: { ...media, mimetype: 'video/mp4', seconds: 5, ptv: true } }],
	['audio-basic', { audio: { ...media, mimetype: 'audio/ogg; codecs=opus', seconds: 7, ptt: true } }],
	['sticker-basic', { sticker: { ...media, mimetype: 'image/webp', height: 512, width: 512 } }],
	['document-basic', { document: { ...media, mimetype: 'application/pdf', fileName: 'laporan.pdf', title: 'Laporan', pageCount: 3 } }],
	[
		'event-basic',
		{
			event: {
				name: 'Rapat RT',
				description: 'Bahasan rutin',
				startTime: 1735689600,
				endTime: 1735693200,
				joinLink: 'https://example.test/meet',
				extraGuestsAllowed: true,
				location: { latitude: -6.2, longitude: 106.8, name: 'Balai' }
			}
		}
	],
	['poll-creation-basic', { pollCreation: { name: 'Makan apa?', options: ['Nasi', 'Mie', 'Sate'], selectableCount: 1, encKey: secret } }],
	[
		'poll-vote-basic',
		{ pollVote: { pollKey: keyRef, encPayload: new Uint8Array([1, 2, 3, 4, 5]), encIv: new Uint8Array([9, 8, 7]), senderTimestampMs: 1700000000000 } }
	],
	['poll-result-basic', { pollResult: { name: 'Makan apa?', votes: [{ optionName: 'Nasi', count: 3 }, { optionName: 'Mie', count: 1 }] } }],
	['album-basic', { album: { expectedImageCount: 2, expectedVideoCount: 1 } }],
	[
		'contacts-basic',
		{
			contacts: {
				displayName: 'Dua kontak',
				list: [
					{ displayName: 'Budi', vcard: 'BEGIN:VCARD\nVERSION:3.0\nFN:Budi\nEND:VCARD' },
					{ displayName: 'Sari', vcard: 'BEGIN:VCARD\nVERSION:3.0\nFN:Sari\nEND:VCARD' }
				]
			}
		}
	],
	['contact-single-basic', { contacts: { list: [{ displayName: 'Budi', vcard: 'BEGIN:VCARD\nVERSION:3.0\nFN:Budi\nEND:VCARD' }] } }],
	['location-basic', { location: { latitude: -6.2, longitude: 106.816666, name: 'Monas', address: 'Jakarta' } }],
	['location-live-basic', { location: { latitude: -6.21, longitude: 106.81, live: true, accuracyInMeters: 12, caption: 'Sedang jalan' } }],
	['reaction-basic', { reaction: { key: keyRef, text: '👍', senderTimestampMs: 1700000000000 } }],
	['button-reply-basic', { buttonReply: { selectedButtonId: 'btn-yes', displayText: 'Ya' } }],
	['list-reply-basic', { listReply: { selectedRowId: 'row-1', title: 'Menu', description: 'Pilihan pertama' } }],
	['group-invite-basic', { groupInvite: { groupJid: '120363001@g.us', inviteCode: 'AbCdEf123', groupName: 'Grup Seru', caption: 'Ayo gabung' } }],
	['pin-basic', { pin: { key: keyRef, type: 'pin', senderTimestampMs: 1700000000000 } }],
	[
		'product-basic',
		{
			product: {
				productId: 'PROD1',
				title: 'Kopi Bubuk',
				description: '250 gram',
				currencyCode: 'IDR',
				priceAmount1000: 45000000,
				retailerId: 'toko1',
				body: 'Silakan dipesan',
				footer: 'Toko A'
			}
		}
	],
	['ai-rich-basic', { aiRichResponse: { text: 'Ringkasan hasil untukmu.' } }],
	['share-phone-basic', { sharePhoneNumber: true }],
	['request-phone-basic', { requestPhoneNumber: true }],
	['delete-basic', { delete: { key: keyRef } }],
	['disappearing-setting-basic', { disappearingSetting: { expirationSeconds: 86400, settingTimestamp: 1700000000000 } }],
	['limit-sharing-basic', { limitSharing: { sharingLimited: true, trigger: 1, initiatedByMe: true } }],
	[
		'sticker-audio-basic',
		{
			stickerAudio: {
				sticker: { ...media, mimetype: 'image/webp' },
				audio: { ...media, mimetype: 'audio/ogg; codecs=opus', seconds: 3, ptt: true }
			}
		}
	],
	[
		'sticker-audio-mentioned-basic',
		{
			stickerAudio: {
				sticker: { ...media, mimetype: 'image/webp' },
				audio: { ...media, mimetype: 'audio/ogg; codecs=opus', seconds: 3, ptt: true },
				mentions: ['628333@s.whatsapp.net']
			}
		}
	],
	[
		'sticker-pack-basic',
		{
			stickerPack: {
				stickerPackId: 'pack1',
				name: 'Paket Lucu',
				publisher: 'AunuCore',
				stickers: [{ fileName: '01.webp', emojis: ['😀'], isAnimated: true }, { fileName: '02.webp' }],
				packDescription: 'Paket pertama'
			}
		}
	],
	[
		'interactive-card-biz-basic',
		{
			interactive: {
				headerTitle: 'Judul Kartu',
				bodyText: 'Isi kartu interaktif',
				footerText: 'Kaki kartu',
				buttons: [{ name: 'cta', paramsJson: '{"id":"cta-1"}' }]
			}
		}
	],
	[
		'interactive-carousel-basic',
		{
			interactive: {
				bodyText: 'Pilih satu',
				cards: [
					{ headerTitle: 'Kartu 1', bodyText: 'Isi 1', buttons: [{ name: 'cta', paramsJson: '{"id":"c1"}' }] },
					{ headerTitle: 'Kartu 2', bodyText: 'Isi 2' }
				]
			}
		}
	],
	[
		'buttons-basic',
		{ buttons: { contentText: 'Pilih jawaban', footerText: 'Cepat ya', buttons: [{ buttonId: 'b1', displayText: 'Satu' }, { buttonId: 'b2', displayText: 'Dua' }] } }
	],
	[
		'list-basic',
		{
			list: {
				title: 'Daftar Menu',
				buttonText: 'Buka',
				description: 'Pilih menu',
				sections: [{ title: 'Utama', rows: [{ title: 'Nasi', rowId: 'r1' }, { title: 'Mie', description: 'Pedas', rowId: 'r2' }] }]
			}
		}
	],
	['a2ui-basic', { a2ui: { uuid: 'uuid-1', data: '{"type":"im_a2ui","components":[]}', type: 'im_a2ui', fallback: 'Widget', text: 'Widget untukmu' } }],
	[
		'chat-theme-solid-basic',
		{
			chatTheme: {
				settingTimestampMs: 1700000000000,
				colorSchemeId: 'scheme-1',
				wallpaper: { kind: 'solidColor', backgroundLightArgb: 0xff112233, backgroundDarkArgb: 0xff445566, isDoodleEnabled: true }
			}
		}
	],
	['chat-theme-clear-basic', { chatTheme: { clearTheme: true } }],
	['member-label-basic', { memberLabel: { label: 'TAGLABEL', labelTimestamp: 1765000000, showAdminBadge: true } }],
	['member-label-clear-basic', { memberLabel: { label: '' } }],
	['chat-theme-stock-basic', { chatTheme: { wallpaper: { kind: 'stockImage', stockImageId: 'stock-7', dimLevel: 0.5 } } }],
	[
		'interactive-cta-call-basic',
		{ interactive: { bodyText: 'Hubungi kami', buttons: [{ name: 'cta_call', paramsJson: '{"display_text":"Telepon","id":"call-1"}' }] } }
	]
]

const specText = readFileSync(new URL('../spec/content-catalog.md', import.meta.url), 'utf8')
const specHexFor = (name) => {
	const match = new RegExp(`"name": "${name}",\\s*"shape": "[^"]*",\\s*"bytes": "([0-9a-f]+)"`).exec(specText)
	assert.ok(match, `spec carries a real hex vector named ${name}`)
	return match[1]
}

test('every catalog shape round-trips build -> parse with an equal shape', () => {
	for (const [name, content] of CASES) {
		const bytes = buildMessageProto(content)
		const parsed = parseMessageProto(bytes)
		assert.deepEqual(parsed.content, content, `${name} round-trip`)
		assert.equal(contentKindOf(parsed.content), contentKindOf(content), `${name} kind`)
	}
})

test('the forward wrapper stamps the inner context and parse unwraps it observably', () => {
	const bytes = buildMessageProto({ forward: { content: { extendedText: { text: 'Teruskan ini' } }, score: 2 } })
	const parsed = parseMessageProto(bytes)
	assert.equal(parsed.forwarded, true)
	assert.equal(parsed.forwardingScore, 2)
	assert.deepEqual(parsed.content, { extendedText: { text: 'Teruskan ini' } })
	assert.equal(specHexFor('forward-basic'), hex(bytes))
})

test('the three named golden vectors match the spec hex byte for byte', () => {
	const byName = new Map(CASES)
	assert.equal(specHexFor('text-conversation-basic'), hex(buildMessageProto(byName.get('text-conversation-basic'))))
	assert.equal(specHexFor('text-extended-quoted-basic'), hex(buildMessageProto(byName.get('text-extended-quoted-basic'))))
	// The interactive vector in the spec is the RELAY result (spec 4.3):
	// it must equal relayOutgoing's bytes with the fixed test secret.
	const interactive = byName.get('interactive-card-biz-basic')
	const relayed = relayOutgoing(buildMessageProto(interactive), { messageSecret: secret })
	assert.equal(specHexFor('interactive-card-biz-basic'), hex(relayed.protoBytes))
})

test('every case vector name in the spec carries the encoder hex', () => {
	const byName = new Map(CASES)
	for (const [name, content] of CASES) {
		if (name === 'interactive-card-biz-basic') {
			continue // relay vector, proven above
		}

		assert.equal(specHexFor(name), hex(buildMessageProto(content)), name)
	}
})

test('generate and relay parity for the interactive family: biz requirement and secret stamp are identical', () => {
	const content = {
		interactive: { bodyText: 'Kartu paritas', buttons: [{ name: 'cta', paramsJson: '{"id":"p1"}' }] }
	}
	const generated = buildOutgoing(content, { messageSecret: secret })
	const relayed = relayOutgoing(buildMessageProto(content), { messageSecret: secret })
	assert.equal(generated.requiresBiz, true)
	assert.equal(relayed.requiresBiz, true)
	assert.deepEqual(relayed.protoBytes, generated.protoBytes)
	assert.deepEqual(relayed.messageSecret, secret)
	const parsed = parseMessageProto(relayed.protoBytes)
	assert.deepEqual(parsed.messageSecret, secret)
	// A relay that starts from an already-stamped proto keeps the stamp.
	const relayedAgain = relayOutgoing(generated.protoBytes)
	assert.deepEqual(relayedAgain.protoBytes, generated.protoBytes)
})

test('secureMetaServiceLabel forces the biz requirement and a stamp on a plain shape', () => {
	const built = buildOutgoing({ text: 'Label meta' }, { secureMetaServiceLabel: true, messageSecret: secret })
	assert.equal(built.requiresBiz, true)
	assert.deepEqual(parseMessageProto(built.protoBytes).messageSecret, secret)
	const plain = buildOutgoing({ text: 'Label meta' })
	assert.equal(plain.requiresBiz, false)
	assert.equal(plain.messageSecret, undefined)
})

test('viewOnce modifiers wrap and unwrap for v1, v2 and the v2 extension', () => {
	for (const version of ['v1', 'v2', 'v2ext']) {
		const bytes = buildMessageProto({ text: 'Sekali lihat' }, { viewOnce: version })
		const parsed = parseMessageProto(bytes)
		assert.equal(parsed.viewOnce, version)
		assert.deepEqual(parsed.content, { text: 'Sekali lihat' })
	}

	assert.equal(specHexFor('viewonce-v2-basic'), hex(buildMessageProto({ text: 'Sekali lihat' }, { viewOnce: 'v2' })))
})

test('ai label modifier stamps and parses back', () => {
	const bytes = buildMessageProto({ text: 'Dari asisten' }, { aiLabel: true })
	assert.equal(parseMessageProto(bytes).aiLabel, true)
	assert.equal(specHexFor('ai-label-basic'), hex(bytes))
})

const isContentError = (code) => (err) => err instanceof KernelError && err.code === code

test('validation rejects malformed inputs with structured content/* errors', () => {
	assert.throws(() => buildMessageProto({ text: '' }), isContentError('content/invalid-text'))
	assert.throws(() => buildMessageProto({ pollCreation: { name: 'P?', options: [] } }), isContentError('content/invalid-poll-options'))
	assert.throws(
		() => buildMessageProto({ extendedText: { text: 'halo', mentions: ['ok@s.whatsapp.net', 42] } }),
		isContentError('content/invalid-mentions')
	)
	assert.throws(
		() => buildMessageProto({ extendedText: { text: 'halo', quoted: { id: '', chat: '628111@s.whatsapp.net', sender: '628222@s.whatsapp.net' } } }),
		isContentError('content/invalid-quote-key')
	)
	assert.throws(
		() => buildMessageProto({ extendedText: { text: 'halo', quoted: { id: 'Q1', chat: '628111@s.whatsapp.net' } } }),
		isContentError('content/invalid-quote-key')
	)
	assert.throws(() => buildMessageProto({ interactive: {} }), isContentError('content/invalid-interactive'))
	assert.throws(() => buildMessageProto({ reaction: { key: { chat: '', id: '' }, text: 'x' } }), isContentError('content/invalid-message-key'))
	assert.throws(() => buildMessageProto({ document: { ...media, mimetype: 'application/pdf', fileName: '' } }), isContentError('content/invalid-string'))
	assert.throws(() => buildMessageProto({}), isContentError('content/invalid-content'))
	assert.throws(() => parseMessageProto(new Uint8Array(0)), isContentError('content/empty-message'))
})

test('stickerAudio soundSha256 validation fails with content/invalid-sound-sticker', () => {
	const stickerAudio = {
		sticker: { ...media, mimetype: 'image/webp' },
		audio: { ...media, mimetype: 'audio/ogg; codecs=opus', seconds: 3, ptt: true }
	}
	assert.throws(
		() => buildMessageProto({ stickerAudio: { ...stickerAudio, soundSha256: 'abc123' } }),
		isContentError('content/invalid-sound-sticker')
	)
	assert.throws(
		() => buildMessageProto({ stickerAudio: { ...stickerAudio, soundSha256: 'z'.repeat(64) } }),
		isContentError('content/invalid-sound-sticker')
	)
	// A well-formed 64-hex hash is accepted (it is a caller-side record, not a proto field).
	assert.doesNotThrow(() => buildMessageProto({ stickerAudio: { ...stickerAudio, soundSha256: 'a'.repeat(64) } }))
})

test('relay of a parsed stickerAudio re-encodes byte-identically (generate/relay parity)', () => {
	for (const name of ['sticker-audio-basic', 'sticker-audio-mentioned-basic']) {
		const content = new Map(CASES).get(name)
		const bytes = buildMessageProto(content)
		const parsed = parseMessageProto(bytes)
		assert.deepEqual(parsed.content, content, `${name} parse`)
		const relayed = relayOutgoing(bytes)
		assert.equal(hex(relayed.protoBytes), hex(bytes), `${name} relay bytes`)
	}
})

test('fix: a media key that is not exactly 32 bytes is rejected at the encode boundary (HB-523)', () => {
	const shortKey = new Uint8Array(16).fill(0x33)
	assert.throws(
		() => buildMessageProto({ image: { ...media, mediaKey: shortKey } }),
		isContentError('content/invalid-bytes')
	)
	assert.throws(
		() => buildMessageProto({ image: { ...media, mediaKey: new Uint8Array(33).fill(0x33) } }),
		isContentError('content/invalid-bytes')
	)
	// The relay path parses wire bytes first, so a short key can reach
	// it from a peer: hand-build an image proto (Message field 3; url
	// field 1, mimetype field 2, fileSha256 field 4, mediaKey field 8)
	// carrying a 16-byte key. HB-982 add. 107: the parse now reads a
	// wrong-length key as absent, so the relay rebuild rejects the
	// media as keyless instead of encoding the short key.
	const shortKeyWireBytes = new ProtoWriter()
		.bytesField(
			3,
			new ProtoWriter()
				.stringField(1, 'https://mmg.whatsapp.net/m/abc')
				.stringField(2, 'image/jpeg')
				.bytesField(4, new Uint8Array(32).fill(0x11))
				.bytesField(8, shortKey)
				.finish()
		)
		.finish()
	assert.equal(parseMessageProto(shortKeyWireBytes).content.image.mediaKey, undefined)
	assert.throws(
		() => relayOutgoing(shortKeyWireBytes, { messageSecret: secret }),
		isContentError('content/invalid-media-key')
	)
	// A 32-byte key still encodes and round-trips.
	const bytes = buildMessageProto({ image: { ...media, mediaKey: mkey } })
	assert.equal(parseMessageProto(bytes).content.image.mediaKey.length, 32)
})

test('addressing: a PN-only kind addressed to an unknown LID is held with content/address-held', () => {
	assert.throws(() => assertAddressable('interactive', '123456789@lid'), isContentError('content/address-held'))
	// Explicit opt-in releases the hold, observably.
	const opted = assertAddressable('interactive', '123456789@lid', { allowLidWhenPnUnknown: true })
	assert.equal(opted.address, '123456789@lid')
	// A known PN form (via the identity map) rewrites the address instead of holding.
	const identity = new IdentityMap()
	identity.link('628111@s.whatsapp.net', '123456789@lid')
	const rewritten = assertAddressable('interactive', '123456789@lid', { identity })
	assert.equal(rewritten.address, '628111@s.whatsapp.net')
	assert.equal(rewritten.rewritten, true)
	// Non-PN-only kinds follow the chat addressing mode untouched.
	const plain = assertAddressable('text', '123456789@lid')
	assert.equal(plain.address, '123456789@lid')
})

test('sender key distribution proto round-trips (group pipeline companion shape)', () => {
	const bytes = buildMessageProto({ senderKeyDistribution: { groupId: '120363001@g.us', distribution: new Uint8Array([7, 7, 7]) } })
	assert.deepEqual(parseMessageProto(bytes).content, {
		senderKeyDistribution: { groupId: '120363001@g.us', distribution: new Uint8Array([7, 7, 7]) }
	})
	assert.equal(specHexFor('distribution-basic'), hex(bytes))
})

test('bus type sanity: the messages event map compiles against TypedBus', () => {
	const bus = new TypedBus()
	assert.equal(bus.listenerCount(), 0)
})
