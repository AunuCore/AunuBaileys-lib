// fix331-fix1559 — batch 3.0.31 (HB-1043 addendum 51,
// run-3069): the sticker-pack builder returned inputs
// the encoder refuses, after the upload had landed —
// name/publisher outside the string domain, caption /
// packDescription read after the upload and stamped
// verbatim, emojis aliased from the caller without
// judgement. Text and emojis are now snapshotted and
// judged against the encoder domains before the first
// upload, so an out-of-domain pack refuses with zero
// uploads instead of orphaning a blob. Fully offline.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { computeMediaEncSha256 } from '../dist/esm/services/media.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { buildStickerPack } from '../dist/esm/services/sticker-pack.js'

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
	for (const c of chunks) {
		bodyLength += c.length
	}

	const out = new Uint8Array(12 + bodyLength)
	out.set([0x52, 0x49, 0x46, 0x46], 0)
	new DataView(out.buffer).setUint32(4, 4 + bodyLength, true)
	out.set([0x57, 0x45, 0x42, 0x50], 8)
	let cursor = 12
	for (const c of chunks) {
		out.set(c, cursor)
		cursor += c.length
	}

	return out
}

const vp8lWebP = (w = 8, h = 8) => {
	const bits = (w - 1) | ((h - 1) << 14)
	const data = new Uint8Array(6)
	data[0] = 0x2f
	new DataView(data.buffer).setUint32(1, bits, true)
	return riffWrap([chunkBytes('VP8L', data)])
}

const sha256 = (b) => new Uint8Array(createHash('sha256').update(b).digest())
const KEY = new Uint8Array(32).fill(9)

const fakeUpload = (onCall) => {
	const calls = []
	return {
		calls,
		uploadMedia: async (bytes, options) => {
			calls.push(options.mediaType)
			if (onCall) {
				onCall(bytes, options)
			}

			const key = options.mediaKey ?? KEY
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

const baseReq = (over = {}) => ({
	name: 'Pack',
	publisher: 'Pub',
	stickerPackId: 'PACK1',
	stickers: [{ bytes: vp8lWebP(8, 8), emojis: ['x'] }],
	cover: vp8lWebP(4, 4),
	...over
})

const hasCode = (code) => (err) => err instanceof KernelError && err.code === code

test('fix1559 control: a healthy pack builds and encodes', async () => {
	const up = fakeUpload()
	const input = await buildStickerPack(baseReq({ caption: 'hello', packDescription: 'a pack' }), {
		upload: up,
		nowSeconds: () => 1893456000
	})
	assert.equal(up.calls.length, 1)
	assert.doesNotThrow(() => buildMessageProto({ stickerPack: input }))
})

test('fix1559: a lone-surrogate name refuses before any upload', async () => {
	const up = fakeUpload()
	await assert.rejects(buildStickerPack(baseReq({ name: 'bad\ud800name' }), { upload: up }), hasCode('sticker-pack/invalid-request'))
	assert.equal(up.calls.length, 0)
})

test('fix1559: an over-cap publisher refuses before any upload', async () => {
	const up = fakeUpload()
	await assert.rejects(
		buildStickerPack(baseReq({ publisher: 'p'.repeat(262_145) }), { upload: up }),
		hasCode('sticker-pack/invalid-request')
	)
	assert.equal(up.calls.length, 0)
})

test('fix1559: a control-bearing caption refuses before any upload', async () => {
	const up = fakeUpload()
	await assert.rejects(buildStickerPack(baseReq({ caption: 'hi\u001b[31mred' }), { upload: up }), hasCode('sticker-pack/invalid-request'))
	assert.equal(up.calls.length, 0)
})

test('fix1559: an over-cap packDescription refuses before any upload', async () => {
	const up = fakeUpload()
	await assert.rejects(
		buildStickerPack(baseReq({ packDescription: 'd'.repeat(70_000) }), { upload: up }),
		hasCode('sticker-pack/invalid-request')
	)
	assert.equal(up.calls.length, 0)
})

test('fix1559: a non-string emoji refuses before any upload', async () => {
	const up = fakeUpload()
	await assert.rejects(
		buildStickerPack(baseReq({ stickers: [{ bytes: vp8lWebP(), emojis: ['ok', 42] }] }), { upload: up }),
		hasCode('sticker-pack/invalid-request')
	)
	assert.equal(up.calls.length, 0)
})

test('fix1559: emojis past the per-sticker unique cap refuse before any upload', async () => {
	const up = fakeUpload()
	const emojis = Array.from({ length: 65 }, (_, i) => `e${i}`)
	await assert.rejects(
		buildStickerPack(baseReq({ stickers: [{ bytes: vp8lWebP(), emojis }] }), { upload: up }),
		hasCode('sticker-pack/invalid-request')
	)
	assert.equal(up.calls.length, 0)
})

test('fix1559: emojis are snapshotted — caller mutation during the upload cannot change the pack', async () => {
	const emojis = ['ok']
	const up = fakeUpload(() => {
		emojis.push('late')
	})
	const input = await buildStickerPack(baseReq({ stickers: [{ bytes: vp8lWebP(), emojis }] }), { upload: up })
	assert.deepEqual(input.stickers[0].emojis, ['ok'])
	assert.notEqual(input.stickers[0].emojis, emojis)
	assert.doesNotThrow(() => buildMessageProto({ stickerPack: input }))
})

test('fix1559: the caption is snapshotted before the upload — a mid-upload swap is ignored', async () => {
	const req = baseReq({ caption: 'clean' })
	const up = fakeUpload(() => {
		req.caption = 'evil\u001b[31m'
	})
	const input = await buildStickerPack(req, { upload: up })
	assert.equal(input.caption, 'clean')
	assert.doesNotThrow(() => buildMessageProto({ stickerPack: input }))
})
