// fix317-c-photo.test.mjs — HB-698 addendum 25 + HB-974 addendum 2
// regression tests.
//
// HB-698 addendum 25: PhotoReactions checked `disposed` only at
// entry, so a dispose landing during the upload, sleep or send
// await still let the remaining reactions go out, and the upload
// cache dispose had just cleared was refilled behind it.
//
// HB-974 addendum 2: the upload-descriptor guard was looser than
// the proto encoder for the remaining sticker fields (and let
// whitespace-only url/mimetype and malformed directPath through),
// so an encoder-invalid descriptor was cached for the 6-hour
// reuse window and every retry failed at encode time without
// ever uploading again.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { computeMediaEncSha256 } from '../dist/esm/services/media.js'
import { PhotoReactions } from '../dist/esm/services/photo-reactions.js'

// HB-1037 addendum 2 fixture amendment: real VP8L containers
// (a bare RIFF/WEBP header is no longer a webp sticker).
const webp = new Uint8Array(Buffer.from('524946461c000000574542505650384c0f0000002f09c002000000000000000000000000', 'hex'))
const webp2 = new Uint8Array(Buffer.from('524946461c000000574542505650384c0f0000002f0ac002000000000000000000000000', 'hex'))
const key = { chat: '628111@s.whatsapp.net', id: 'M1' }
// HB-957 addendum 2 fixture amendment: the descriptor hash
// is the SHA-256 of the bytes handed to the port.
// HB-957 addendum 3 + HB-1018 addendum 86 (G50): the
// descriptor names the bytes it describes (10x12 canvas)
// and carries a media key, so the encoder trial passes.
const good = (bytes = webp) => ({
	url: 'https://mmg.whatsapp.net/v/x',
	mimetype: 'image/webp',
	fileSha256: new Uint8Array(createHash('sha256').update(bytes).digest()),
	mediaKey: new Uint8Array(32).fill(2),
	directPath: '/v/x',
	width: 10,
	height: 12
})
const defer = () => {
	let resolve
	const promise = new Promise((r) => {
		resolve = r
	})
	return { promise, resolve }
}
const tick = () => new Promise((resolve) => setImmediate(resolve))
const rejectsWithCode = async (promise, code) => {
	await assert.rejects(promise, (error) => error && error.code === code)
}

// ---- HB-698 addendum 25: dispose in flight -----------------------------------

test('HB-698 add. 25: dispose during the upload await sends nothing and caches nothing', async () => {
	const gate = defer()
	let sends = 0
	const reactions = new PhotoReactions({
		upload: () => gate.promise,
		send: async () => {
			sends += 1
		}
	})
	const pending = reactions.sendStickerReaction(key, webp)
	await tick()
	reactions.dispose()
	gate.resolve(good())
	await rejectsWithCode(pending, 'runtime/photo-reaction-disposed')
	assert.equal(sends, 0)
	assert.equal(reactions.cachedUploads, 0)
})

test('HB-698 add. 25: dispose during the sleep between sends stops the next reaction', async () => {
	const gate = defer()
	let sends = 0
	const reactions = new PhotoReactions({
		upload: async (bytes) => good(bytes),
		send: async () => {
			sends += 1
		},
		sleep: () => gate.promise
	})
	const pending = reactions.sendStickerReaction(key, webp, { count: 2, delayMs: 10 })
	await tick()
	await tick()
	assert.equal(sends, 1)
	reactions.dispose()
	gate.resolve()
	await rejectsWithCode(pending, 'runtime/photo-reaction-disposed')
	assert.equal(sends, 1)
})

test('HB-698 add. 25: dispose during a send await stops the next reaction', async () => {
	const gate = defer()
	let sends = 0
	const reactions = new PhotoReactions({
		upload: async (bytes) => good(bytes),
		send: async () => {
			sends += 1
			if (sends === 1) {
				await gate.promise
			}
		}
	})
	const pending = reactions.sendStickerReaction(key, webp, { count: 2 })
	await tick()
	await tick()
	assert.equal(sends, 1)
	reactions.dispose()
	gate.resolve()
	await rejectsWithCode(pending, 'runtime/photo-reaction-disposed')
	assert.equal(sends, 1)
})

test('HB-698 add. 25: dispose during the second sticker prepare sends nothing and refills no cache', async () => {
	const gate = defer()
	let uploads = 0
	let sends = 0
	const reactions = new PhotoReactions({
		upload: () => {
			uploads += 1
			return uploads === 1 ? Promise.resolve(good(webp)) : gate.promise
		},
		send: async () => {
			sends += 1
		}
	})
	const pending = reactions.sendStickerReaction(key, [webp, webp2])
	await tick()
	await tick()
	assert.equal(uploads, 2)
	reactions.dispose()
	gate.resolve(good(webp2))
	await rejectsWithCode(pending, 'runtime/photo-reaction-disposed')
	assert.equal(sends, 0)
	assert.equal(reactions.cachedUploads, 0)
})

test('HB-698 add. 25: dispose during the converter await never starts the upload', async () => {
	const gate = defer()
	let uploads = 0
	const reactions = new PhotoReactions({
		upload: async () => {
			uploads += 1
			return good()
		},
		send: async () => {},
		convertToSticker: () => gate.promise
	})
	const pending = reactions.sendStickerReaction(key, new Uint8Array([1, 2, 3]))
	await tick()
	reactions.dispose()
	gate.resolve(webp)
	await rejectsWithCode(pending, 'runtime/photo-reaction-disposed')
	assert.equal(uploads, 0)
	assert.equal(reactions.cachedUploads, 0)
})

test('HB-698 add. 25 control: a normal run still sends, and dispose before the call still refuses', async () => {
	let sends = 0
	const reactions = new PhotoReactions({
		upload: async (bytes) => good(bytes),
		send: async (_chat, content) => {
			sends += 1
			buildMessageProto(content)
		}
	})
	assert.equal(await reactions.sendStickerReaction(key, webp, { count: 2 }), 2)
	assert.equal(sends, 2)
	assert.equal(reactions.cachedUploads, 1)
	reactions.dispose()
	await rejectsWithCode(reactions.sendStickerReaction(key, webp), 'runtime/photo-reaction-disposed')
	assert.equal(sends, 2)
})

// ---- HB-974 addendum 2: descriptor guard as strict as the encoder ------------

const invalidPatches = [
	['width -1', { width: -1 }],
	['height NaN', { height: Number.NaN }],
	['width past the safe-integer bound', { width: Number.MAX_SAFE_INTEGER + 1 }],
	['isAnimated string', { isAnimated: 'yes' }],
	['isAvatar number', { isAvatar: 1 }],
	['isLottie string', { isLottie: 'x' }],
	['emojis number', { emojis: 42 }],
	['caption number', { caption: 42 }],
	['jpegThumbnail string', { jpegThumbnail: 'x' }],
	['jpegThumbnail empty bytes', { jpegThumbnail: new Uint8Array(0) }],
	['url whitespace-only', { url: '   ' }],
	['mimetype whitespace-only', { mimetype: '  ' }],
	['directPath whitespace remainder', { directPath: '/   ' }],
	['directPath relative', { directPath: 'v/x' }],
	['directPath parent segment', { directPath: '/v/../x' }],
	['mediaKeyTimestamp past the safe-integer bound', { mediaKeyTimestamp: Number.MAX_SAFE_INTEGER + 1 }],
	['fileLength past the safe-integer bound', { fileLength: Number.MAX_SAFE_INTEGER + 1 }]
]

for (const [name, patch] of invalidPatches) {
	test(`HB-974 add. 2: descriptor with ${name} is refused and never cached`, async () => {
		let uploads = 0
		let sends = 0
		const reactions = new PhotoReactions({
			upload: async () => {
				uploads += 1
				return { ...good(), ...patch }
			},
			send: async (_chat, content) => {
				sends += 1
				buildMessageProto(content)
			}
		})
		await rejectsWithCode(reactions.sendStickerReaction(key, webp), 'runtime/photo-reaction-invalid-upload')
		assert.equal(sends, 0)
		assert.equal(reactions.cachedUploads, 0)
		// The retry uploads again instead of reusing a poisoned entry.
		await rejectsWithCode(reactions.sendStickerReaction(key, webp), 'runtime/photo-reaction-invalid-upload')
		assert.equal(uploads, 2)
		assert.equal(reactions.cachedUploads, 0)
	})
}

test('HB-974 add. 2 control: a fully populated valid descriptor encodes, sends and caches once', async () => {
	let uploads = 0
	let sends = 0
	const reactions = new PhotoReactions({
		upload: async () => {
			uploads += 1
			return {
				...good(),
				// Batch 3.0.25 amendment (item 76): the enc hash is
				// the one this mediaKey produces over the bytes.
				fileEncSha256: computeMediaEncSha256(new Uint8Array(32).fill(2), 'sticker', webp),
				mediaKey: new Uint8Array(32).fill(2),
				fileLength: webp.length,
				mediaKeyTimestamp: 1700000000,
				// HB-729 addendum 14 (G50): jpegThumbnail/caption
				// have no sticker wire slot and now refuse
				// instead of dropping silently.
				isAnimated: false,
				isAvatar: false,
				isLottie: false,
				emojis: 'x'
			}
		},
		send: async (_chat, content) => {
			sends += 1
			buildMessageProto(content)
		}
	})
	assert.equal(await reactions.sendStickerReaction(key, webp), 1)
	assert.equal(await reactions.sendStickerReaction(key, webp), 1)
	assert.equal(sends, 2)
	assert.equal(uploads, 1)
	assert.equal(reactions.cachedUploads, 1)
})

test('HB-974 add. 2 control: a descriptor missing fileSha256 is still refused and never cached', async () => {
	let uploads = 0
	const reactions = new PhotoReactions({
		upload: async () => {
			uploads += 1
			const descriptor = good()
			delete descriptor.fileSha256
			return descriptor
		},
		send: async () => {}
	})
	await rejectsWithCode(reactions.sendStickerReaction(key, webp), 'runtime/photo-reaction-invalid-upload')
	await rejectsWithCode(reactions.sendStickerReaction(key, webp), 'runtime/photo-reaction-invalid-upload')
	assert.equal(uploads, 2)
	assert.equal(reactions.cachedUploads, 0)
})
