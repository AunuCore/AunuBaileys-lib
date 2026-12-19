// fix328-feat-sticker-pack — batch 3.0.28 feature
// allocation (upstream 7.2.4 delta): the sticker-pack
// builder assembles validated WebP stickers plus the
// tray icon into the recorded stored-ZIP container and
// uploads it under the sticker-pack media type (the
// thumbnail under thumbnail-sticker-pack with the same
// media key). Non-WebP sources convert only through the
// host port; failed stickers skip; a pack with no
// surviving sticker refuses.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { computeMediaEncSha256 } from '../dist/esm/services/media.js'
import { buildMessageProto, parseMessageProto } from '../dist/esm/services/message-proto.js'
import { buildStickerPack, buildStoredZip } from '../dist/esm/services/sticker-pack.js'

const chunkBytes = (fourCC, data) => {
	const out = new Uint8Array(8 + data.length + (data.length % 2))
	for (let i = 0; i < 4; i++) {
		out[i] = fourCC.charCodeAt(i)
	}

	new DataView(out.buffer).setUint32(4, data.length, true)
	out.set(data, 8)
	return out
}

const riffWrap = (chunks) => {
	let bodyLength = 0
	for (const chunk of chunks) {
		bodyLength += chunk.length
	}

	const out = new Uint8Array(12 + bodyLength)
	out.set([0x52, 0x49, 0x46, 0x46], 0)
	new DataView(out.buffer).setUint32(4, 4 + bodyLength, true)
	out.set([0x57, 0x45, 0x42, 0x50], 8)
	let cursor = 12
	for (const chunk of chunks) {
		out.set(chunk, cursor)
		cursor += chunk.length
	}

	return out
}

const vp8lData = (width, height) => {
	const bits = (width - 1) | ((height - 1) << 14)
	const data = new Uint8Array(6)
	data[0] = 0x2f
	new DataView(data.buffer).setUint32(1, bits, true)
	return data
}

const vp8lWebP = (width = 8, height = 8) => riffWrap([chunkBytes('VP8L', vp8lData(width, height))])

const animWebP = (width = 8, height = 8) => {
	const vp8x = new Uint8Array(10)
	vp8x[0] = 0x02
	for (let i = 0; i < 3; i++) {
		vp8x[4 + i] = ((width - 1) >>> (8 * i)) & 0xff
		vp8x[7 + i] = ((height - 1) >>> (8 * i)) & 0xff
	}

	const frameHeader = new Uint8Array(16)
	const put24 = (at, value) => {
		frameHeader[at] = value & 0xff
		frameHeader[at + 1] = (value >> 8) & 0xff
		frameHeader[at + 2] = (value >> 16) & 0xff
	}
	put24(6, width - 1)
	put24(9, height - 1)
	frameHeader[12] = 100
	const frame = chunkBytes('ANMF', new Uint8Array([...frameHeader, ...chunkBytes('VP8L', vp8lData(width, height))]))
	return riffWrap([chunkBytes('VP8X', vp8x), chunkBytes('ANIM', new Uint8Array(6)), frame])
}

const sha256 = (bytes) => new Uint8Array(createHash('sha256').update(bytes).digest())

const fakeUpload = () => {
	const calls = []
	const mediaKey = new Uint8Array(32).fill(9)
	return {
		calls,
		uploadMedia: async (bytes, options) => {
			calls.push({ bytes, options })
			const key = options.mediaKey ?? mediaKey
			return {
				directPath: `/v/${options.mediaType}`,
				url: 'https://example.invalid/x',
				mediaKey: key,
				fileSha256: sha256(bytes),
				fileEncSha256: computeMediaEncSha256(key, options.mediaType, bytes)
			}
		}
	}
}

test('feat: buildStoredZip writes a stored-method container', () => {
	const zip = buildStoredZip([
		{ name: 'a.webp', bytes: vp8lWebP() },
		{ name: 'PACK.webp', bytes: vp8lWebP(4, 4) }
	])
	assert.equal(zip[0], 0x50)
	assert.equal(zip[1], 0x4b)
	const text = new TextDecoder('latin1').decode(zip)
	assert.ok(text.includes('a.webp'))
	assert.ok(text.includes('PACK.webp'))
	assert.deepEqual(
		[...buildStoredZip([{ name: 'a.webp', bytes: vp8lWebP() }])],
		[...buildStoredZip([{ name: 'a.webp', bytes: vp8lWebP() }])]
	)
})

test('feat: buildStickerPack uploads the pack and returns a sendable input', async () => {
	const upload = fakeUpload()
	const input = await buildStickerPack(
		{
			name: 'Pack',
			publisher: 'Pub',
			stickerPackId: 'PACK1',
			stickers: [{ bytes: vp8lWebP(8, 8), emojis: ['x'] }, { bytes: animWebP() }],
			cover: vp8lWebP(4, 4)
		},
		{ upload, nowSeconds: () => 1893456000 }
	)
	assert.equal(upload.calls.length, 1)
	assert.equal(upload.calls[0].options.mediaType, 'sticker-pack')
	assert.equal(input.stickers.length, 2)
	assert.equal(input.stickers[1].isAnimated, true)
	assert.match(input.stickers[0].fileName, /^[0-9a-f]{64}\.webp$/)
	assert.equal(input.trayIconFileName, 'PACK1.webp')
	assert.equal(input.stickerPackOrigin, 2)
	assert.equal(input.mediaKeyTimestamp, 1893456000)
	const parsed = parseMessageProto(buildMessageProto({ stickerPack: input }))
	assert.equal(parsed.content.stickerPack.directPath, '/v/sticker-pack')
})

test('feat: thumbnail rides the pack media key; its failure is non-fatal', async () => {
	const upload = fakeUpload()
	const input = await buildStickerPack(
		{ name: 'P', publisher: 'Q', stickers: [{ bytes: vp8lWebP() }], cover: vp8lWebP() },
		{
			upload,
			// fix1562 (HB-974 addendum 80): the thumbnail
			// bytes carry a readable JPEG SOF header
			// proving 252x252 — a bare SOI magic no
			// longer stamps a dimension claim.
			thumbnail: async () => ({
				bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0xfc, 0x00, 0xfc, 0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01, 0xff, 0xd9]),
				height: 252,
				width: 252
			})
		}
	)
	assert.equal(upload.calls.length, 2)
	assert.equal(upload.calls[1].options.mediaType, 'thumbnail-sticker-pack')
	assert.deepEqual([...upload.calls[1].options.mediaKey], [...new Uint8Array(32).fill(9)])
	assert.equal(input.thumbnailHeight, 252)
	assert.ok(typeof input.imageDataHash === 'string' && input.imageDataHash.length > 0)

	const failing = await buildStickerPack(
		{ name: 'P', publisher: 'Q', stickers: [{ bytes: vp8lWebP() }], cover: vp8lWebP() },
		{
			upload: fakeUpload(),
			thumbnail: async () => {
				throw new Error('no image lib')
			}
		}
	)
	assert.equal(failing.thumbnailDirectPath, undefined)
})

test('feat: non-WebP stickers need the conversion port; failures skip, all-fail refuses', async () => {
	const upload = fakeUpload()
	const input = await buildStickerPack(
		{ name: 'P', publisher: 'Q', stickers: [{ bytes: new Uint8Array([1, 2, 3]) }, { bytes: vp8lWebP() }], cover: vp8lWebP() },
		{ upload }
	)
	assert.equal(input.stickers.length, 1)

	const converted = await buildStickerPack(
		{ name: 'P', publisher: 'Q', stickers: [{ bytes: new Uint8Array([1, 2, 3]) }], cover: new Uint8Array([4, 5]) },
		{ upload: fakeUpload(), convert: async () => vp8lWebP(6, 6) }
	)
	assert.equal(converted.stickers.length, 1)

	await assert.rejects(
		buildStickerPack(
			{ name: 'P', publisher: 'Q', stickers: [{ bytes: new Uint8Array([1]) }], cover: vp8lWebP() },
			{ upload: fakeUpload() }
		),
		/no sticker survived/
	)
	await assert.rejects(
		buildStickerPack({ name: 'P', publisher: 'Q', stickers: [{ bytes: vp8lWebP() }], cover: new Uint8Array(0) }, { upload: fakeUpload() }),
		/tray icon/
	)
})
