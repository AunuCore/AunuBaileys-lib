// fix328-feat-modern-kinds — batch 3.0.28 feature
// allocation (HB-1088): Message fields 128-131 and the
// modern invite/status kinds (78, 98, 109, 110, 113)
// were unallocated debt; their per-field mapping is now
// recorded from the donor proto and implemented as
// encode+parse content kinds, with the bot-forwarded
// wrapper (104) parsing ordinary inner messages and the
// sticker-pack upload facets (fields 7-9, 13-22)
// completing the pack shape. Round-trips pin
// generate<->relay parity; domain refusals pin the
// recorded enum/address domains.

import assert from 'node:assert/strict'
import test from 'node:test'

import { buildMessageProto, parseMessageProto } from '../dist/esm/services/message-proto.js'

const roundtrip = (content) => {
	const bytes = buildMessageProto(content)
	const parsed = parseMessageProto(bytes)
	const rebuilt = buildMessageProto(parsed.content)
	assert.deepEqual([...rebuilt], [...bytes], 'generate<->relay parity')
	return parsed.content
}

test('feat: splitPaymentUpdate (128) round-trips', () => {
	const parsed = roundtrip({ splitPaymentUpdate: { splitId: 'split-1', participantJid: '628123456789@s.whatsapp.net' } })
	assert.equal(parsed.splitPaymentUpdate.splitId, 'split-1')
	assert.equal(parsed.splitPaymentUpdate.participantJid, '628123456789@s.whatsapp.net')
})

test('feat: music (129) round-trips with embedded music and lyrics', () => {
	const parsed = roundtrip({
		music: {
			embeddedMusic: {
				musicContentMediaId: 'media-1',
				songId: 'song-1',
				author: 'Artist',
				title: 'Title',
				artworkDirectPath: '/v/art',
				artworkSha256: new Uint8Array(32).fill(7),
				isExplicit: true,
				musicSongStartTimeInMs: 1200
			},
			songUri: 'https://example.invalid/song',
			style: 2,
			lyrics: {
				lines: [
					{ startTimeInMs: 0, endTimeInMs: 1000, text: 'la la', wordOffsets: [{ startIndex: 0, endIndex: 2, startOffsetMs: 0, endOffsetMs: 400 }] }
				]
			}
		}
	})
	assert.equal(parsed.music.embeddedMusic.title, 'Title')
	assert.equal(parsed.music.lyrics.lines[0].wordOffsets[0].endIndex, 2)
})

test('feat: statusLinkPreview (130) round-trips and refuses unrecorded styles', () => {
	const parsed = roundtrip({ statusLinkPreview: { style: 3 } })
	assert.equal(parsed.statusLinkPreview.style, 3)
	assert.throws(() => buildMessageProto({ statusLinkPreview: { style: 9 } }), /statusLinkPreview/)
})

test('feat: botPlatformRegistrationSuccess (131) wraps an inner message', () => {
	const parsed = roundtrip({ botPlatformRegistrationSuccess: { message: { text: 'registered' } } })
	assert.equal(parsed.botPlatformRegistrationSuccess.message.text, 'registered')
})

test('feat: botForwarded (104) wraps an ordinary message', () => {
	const parsed = roundtrip({ botForwarded: { message: { text: 'forwarded body' } } })
	assert.equal(parsed.botForwarded.message.text, 'forwarded body')
})

test('feat: newsletter invites (78/113) round-trip and refuse non-channel addresses', () => {
	const admin = roundtrip({
		newsletterAdminInvite: { newsletterJid: '120363123456789012@newsletter', newsletterName: 'Chan', inviteExpiration: 1893456000 }
	})
	assert.equal(admin.newsletterAdminInvite.inviteExpiration, 1893456000)
	const follower = roundtrip({
		newsletterFollowerInvite: { newsletterJid: '120363123456789012@newsletter', caption: 'follow us' }
	})
	assert.equal(follower.newsletterFollowerInvite.caption, 'follow us')
	assert.throws(
		() => buildMessageProto({ newsletterFollowerInvite: { newsletterJid: '628123456789@s.whatsapp.net' } }),
		/newsletter/
	)
})

test('feat: status interaction kinds (98/109/110) round-trip', () => {
	const notification = roundtrip({
		statusNotification: {
			responseMessageKey: { chat: 'status@broadcast', id: 'ABC', participant: '628123456789@s.whatsapp.net' },
			type: 2
		}
	})
	assert.equal(notification.statusNotification.type, 2)
	const quoted = roundtrip({ statusQuoted: { type: 1, text: 'answer' } })
	assert.equal(quoted.statusQuoted.text, 'answer')
	assert.throws(() => buildMessageProto({ statusQuoted: { type: 7 } }), /statusQuoted/)
	const interaction = roundtrip({ statusStickerInteraction: { stickerKey: 'stk-1', type: 1 } })
	assert.equal(interaction.statusStickerInteraction.stickerKey, 'stk-1')
})

test('feat: stickerPack upload facets (7-9, 13-22) round-trip', () => {
	const parsed = roundtrip({
		stickerPack: {
			stickerPackId: 'PACK1',
			name: 'Pack',
			publisher: 'Pub',
			stickers: [{ fileName: 'a.webp', isAnimated: true, emojis: ['x'] }],
			fileLength: 1234,
			fileSha256: new Uint8Array(32).fill(1),
			fileEncSha256: new Uint8Array(32).fill(2),
			mediaKey: new Uint8Array(32).fill(3),
			directPath: '/v/pack',
			mediaKeyTimestamp: 1893456000,
			trayIconFileName: 'PACK1.webp',
			thumbnailDirectPath: '/v/thumb',
			thumbnailSha256: new Uint8Array(32).fill(4),
			thumbnailEncSha256: new Uint8Array(32).fill(5),
			thumbnailHeight: 252,
			thumbnailWidth: 252,
			imageDataHash: 'aGFzaA==',
			stickerPackSize: 1234,
			stickerPackOrigin: 2
		}
	})
	assert.equal(parsed.stickerPack.directPath, '/v/pack')
	assert.equal(parsed.stickerPack.stickerPackOrigin, 2)
	assert.equal(parsed.stickerPack.thumbnailHeight, 252)
})
