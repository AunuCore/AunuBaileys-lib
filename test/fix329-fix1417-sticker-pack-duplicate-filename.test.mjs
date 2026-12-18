// fix1417 (HB-795 addendum 86): sticker-pack builder dedupes
// fileName first-wins and rejects tray/sticker name collisions.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { buildStickerPack } from '../dist/esm/services/sticker-pack.js'
import { computeMediaEncSha256 } from '../dist/esm/services/media.js'

const chunkBytes = (tag, data) => {
	const out = new Uint8Array(8 + data.length + (data.length % 2))
	out.set([...tag].map((c) => c.charCodeAt(0)), 0)
	new DataView(out.buffer).setUint32(4, data.length, true)
	out.set(data, 8)
	return out
}
const webp = (width, height = width) => {
	const bits = (width - 1) | ((height - 1) << 14)
	const data = new Uint8Array(6)
	data[0] = 0x2f
	new DataView(data.buffer).setUint32(1, bits, true)
	const chunk = chunkBytes('VP8L', data)
	const out = new Uint8Array(12 + chunk.length)
	out.set([0x52, 0x49, 0x46, 0x46], 0)
	new DataView(out.buffer).setUint32(4, 4 + chunk.length, true)
	out.set([0x57, 0x45, 0x42, 0x50], 8)
	out.set(chunk, 12)
	return out
}

const fakeUpload = () => {
	const calls = []
	return {
		calls,
		uploadMedia: async (bytes, options) => {
			calls.push({ bytes })
			const mediaKey = options.mediaKey ?? new Uint8Array(32).fill(1)
			return {
				directPath: '/v/sticker-pack/x',
				url: 'https://mmg.whatsapp.net/v/sticker-pack/x',
				mediaKey,
				fileSha256: createHash('sha256').update(bytes).digest(),
				fileEncSha256: computeMediaEncSha256(mediaKey, options.mediaType, bytes),
				fileLength: bytes.byteLength
			}
		}
	}
}

const zipNames = (zip) => {
	const names = []
	let offset = 0
	const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength)
	while (offset + 30 <= zip.byteLength && view.getUint32(offset, true) === 0x04034b50) {
		const nameLen = view.getUint16(offset + 26, true)
		const extraLen = view.getUint16(offset + 28, true)
		const size = view.getUint32(offset + 18, true)
		names.push(new TextDecoder().decode(zip.subarray(offset + 30, offset + 30 + nameLen)))
		offset += 30 + nameLen + extraLen + size
	}
	return names
}

test('fix1417: duplicate sticker bytes produce one ZIP entry', async () => {
	const upload = fakeUpload()
	const same = webp(8)
	const input = await buildStickerPack(
		{
			name: 'Pack',
			publisher: 'Pub',
			stickerPackId: 'pack-1',
			stickers: [
				{ bytes: same, emojis: ['😀'] },
				{ bytes: same, emojis: ['🔥'] },
				{ bytes: webp(16), emojis: ['🎉'] }
			],
			cover: webp(2)
		},
		{ upload, nowSeconds: () => 1893456000 }
	)
	assert.equal(input.stickers.length, 2)
	const names = zipNames(upload.calls[0].bytes)
	assert.equal(new Set(names).size, names.length)
})

test('fix1417: tray icon colliding with a sticker name is rejected', async () => {
	const sticker = webp(8)
	const sha = createHash('sha256').update(sticker).digest('hex')
	await assert.rejects(
		buildStickerPack(
			{
				name: 'Pack',
				publisher: 'Pub',
				stickerPackId: sha,
				stickers: [{ bytes: sticker }],
				cover: webp(2)
			},
			{ upload: fakeUpload(), nowSeconds: () => 1893456000 }
		),
		(error) => error?.code === 'media/invalid-sticker' || /collides/.test(error?.message ?? '')
	)
})
