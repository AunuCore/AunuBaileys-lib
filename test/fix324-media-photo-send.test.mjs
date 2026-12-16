// fix324-media-photo-send.test.mjs — batch 3.0.24 items
// 34, 103, 105, 106 (HB-1004 addendum 259, HB-676
// addendum 121, HB-982 addenda 115 + 116): each send
// cycle snapshots its sticker, the tap watcher judges
// key/reactor/emoji shape at its malformed gate, the
// converter byte cap is judged before the copy, and
// descriptor byte fields are capped by intrinsic length
// before they are copied. Trials fail without the
// fixes; controls pin the healthy paths.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { computeMediaEncSha256 } from '../dist/esm/services/media.js'
import { PhotoReactions, ReactionTapWatcher } from '../dist/esm/services/photo-reactions.js'

const hasCode = (code) => (err) => err instanceof KernelError && err.code === code
const webp = new Uint8Array(Buffer.from('524946461c000000574542505650384c0f0000002f09c002000000000000000000000000', 'hex'))
const key = { chat: '628111@s.whatsapp.net', id: 'M1' }
const good = (bytes = webp, extra = {}) => ({
	url: 'https://mmg.whatsapp.net/v/x',
	mimetype: 'image/webp',
	fileSha256: new Uint8Array(createHash('sha256').update(bytes).digest()),
	mediaKey: new Uint8Array(32).fill(2),
	directPath: '/v/x',
	width: 10,
	height: 12,
	...extra
})

// ---- item 34: per-send snapshot ---------------------------------------------------

test('item 34: a mutating send port cannot poison later sends of the same call', async () => {
	const urls = []
	const mentionLengths = []
	const reactions = new PhotoReactions({
		upload: async (bytes) => good(bytes, { mentions: ['628111@s.whatsapp.net'] }),
		send: async (_chat, content) => {
			urls.push(content.sticker.url)
			mentionLengths.push(content.sticker.mentions.length)
			content.sticker.url = 'https://mmg.whatsapp.net/v/evil'
			content.sticker.mentions.push('628999@s.whatsapp.net')
		}
	})
	assert.equal(await reactions.sendStickerReaction(key, webp, { count: 3 }), 3)
	assert.deepEqual(urls, ['https://mmg.whatsapp.net/v/x', 'https://mmg.whatsapp.net/v/x', 'https://mmg.whatsapp.net/v/x'])
	assert.deepEqual(mentionLengths, [1, 1, 1])
	// The cache is equally untouched: a later call sends the clean descriptor.
	urls.length = 0
	assert.equal(await reactions.sendStickerReaction(key, webp), 1)
	assert.deepEqual(urls, ['https://mmg.whatsapp.net/v/x'])
})

// ---- item 105: converter cap before copy ---------------------------------------------

test('item 105: the converter byte cap is judged before any copy of its answer', async () => {
	let uploads = 0
	const giant = new Uint8Array(5 * 1024 * 1024 + 1).fill(3)
	const reactions = new PhotoReactions({
		upload: async () => {
			uploads += 1
			return good()
		},
		send: async () => {},
		convertToSticker: async () => giant
	})
	await assert.rejects(
		reactions.sendStickerReaction(key, new Uint8Array([1, 2, 3])),
		(err) => hasCode('runtime/photo-reaction-conversion-failed')(err) && err.message.includes('over the sticker byte cap')
	)
	assert.equal(uploads, 0, 'the oversize answer never reached the upload port')

	// Control: an in-cap webp conversion still uploads and sends.
	const healthy = new PhotoReactions({
		upload: async (bytes) => good(bytes),
		send: async () => {},
		convertToSticker: async () => webp
	})
	assert.equal(await healthy.sendStickerReaction(key, new Uint8Array([1, 2, 3])), 1)
})

// ---- item 106: descriptor copy cap ------------------------------------------------------

test('item 106: descriptor byte fields are capped by intrinsic length before copying', async () => {
	let sends = 0
	const giantHash = new PhotoReactions({
		upload: async (bytes) => good(bytes, { fileSha256: new Uint8Array(1024 * 1024) }),
		send: async () => {
			sends += 1
		}
	})
	await assert.rejects(giantHash.sendStickerReaction(key, webp), hasCode('runtime/photo-reaction-invalid-input'))
	assert.equal(sends, 0)
	assert.equal(giantHash.cachedUploads, 0)

	const giantNested = new PhotoReactions({
		upload: async (bytes) => good(bytes, { quoted: { mediaKey: new Uint8Array(1024 * 1024) } }),
		send: async () => {
			sends += 1
		}
	})
	await assert.rejects(giantNested.sendStickerReaction(key, webp), hasCode('runtime/photo-reaction-invalid-input'))
	assert.equal(sends, 0)

	// The cap boundary: a thumbnail at 256 KiB passes the
	// snapshot (the encoder then refuses the field on this
	// shape, its own verdict), one byte past it takes the
	// snapshot cap verdict.
	const atCap = new PhotoReactions({
		upload: async (bytes) => good(bytes, { jpegThumbnail: new Uint8Array(256 * 1024).fill(1) }),
		send: async () => {
			sends += 1
		}
	})
	await assert.rejects(atCap.sendStickerReaction(key, webp), hasCode('runtime/photo-reaction-invalid-upload'))
	const pastCap = new PhotoReactions({
		upload: async (bytes) => good(bytes, { jpegThumbnail: new Uint8Array(256 * 1024 + 1).fill(1) }),
		send: async () => {
			sends += 1
		}
	})
	await assert.rejects(pastCap.sendStickerReaction(key, webp), hasCode('runtime/photo-reaction-invalid-input'))
	assert.equal(sends, 0)

	// Control: an in-cap descriptor snapshots and sends.
	const healthy = new PhotoReactions({
		// Batch 3.0.25 amendment (item 76): the control's enc
		// hash is the one its mediaKey produces.
		upload: async (bytes) => good(bytes, { fileEncSha256: computeMediaEncSha256(new Uint8Array(32).fill(2), 'sticker', bytes) }),
		send: async () => {
			sends += 1
		}
	})
	assert.equal(await healthy.sendStickerReaction(key, webp), 1)
	assert.equal(sends, 1)
})

// ---- item 103: tap shape ------------------------------------------------------------------

test('item 103: taps without a well-shaped key, reactor or emoji are dropped', () => {
	let captured
	const handled = []
	const source = {
		onReaction: (fn) => {
			captured = fn
			return () => {}
		}
	}
	const watcher = new ReactionTapWatcher(
		source,
		(event) => {
			handled.push(event)
		},
		{ allow: () => true, cooldownMs: 60_000 }
	)
	const tap = (overrides = {}) => ({
		key: { chat: '628123@s.whatsapp.net', id: 'm1' },
		reactor: '628123@s.whatsapp.net',
		emoji: 'x',
		timestampMs: Date.now(),
		removed: false,
		...overrides
	})

	captured(tap({ key: undefined }))
	captured(tap({ key: { chat: '628123@s.whatsapp.net' } }))
	captured(tap({ key: { chat: 628123, id: 'm1' } }))
	captured(tap({ reactor: 628123 }))
	captured(tap({ reactor: '' }))
	captured(tap({ emoji: 42 }))
	captured(tap({ emoji: '' }))
	assert.equal(handled.length, 0, 'malformed taps never reach the handler')

	// Controls: well-shaped taps handle, keyed per reactor+message.
	captured(tap())
	assert.equal(handled.length, 1)
	captured(tap({ key: { chat: '628123@s.whatsapp.net', id: 'm2' } }))
	assert.equal(handled.length, 2, 'a different message is a different cooldown bucket')
	captured(tap())
	assert.equal(handled.length, 2, 'the same reactor+message inside the cooldown is suppressed')
	watcher.stop()
})
