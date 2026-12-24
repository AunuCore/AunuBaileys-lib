// fix1405 (HB-1004 addendum 350): the sticker-pack builder
// judged its ports on typeof alone and probed host shapes
// unguarded — a revoked uploadMedia/convert reported a port
// failure where an absent port takes invalid-request /
// invalid-sticker, and a revoked ports object, ZIP entry
// bytes or cover bytes escaped as a raw TypeError. Port
// verdicts now take the liveness probe and the shape probes
// are guarded.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { computeMediaEncSha256 } from '../dist/esm/services/media.js'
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

const vp8lWebP = (width = 8, height = 8) => {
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

const sha256 = (bytes) => new Uint8Array(createHash('sha256').update(bytes).digest())

const fakeUpload = () => {
	const mediaKey = new Uint8Array(32).fill(9)
	return {
		uploadMedia: async (bytes, options) => {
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

const request = () => ({
	name: 'Pack',
	publisher: 'Tester',
	stickers: [{ bytes: vp8lWebP() }],
	cover: vp8lWebP(4, 4)
})

const revoked = (target) => {
	const revocable = Proxy.revocable(target, {})
	revocable.revoke()
	return revocable.proxy
}

const codeOf = async (fn) => {
	try {
		await fn()
	} catch (err) {
		return err?.code
	}
	return undefined
}

test('fix1405: a revoked uploadMedia takes the invalid-request verdict', async () => {
	assert.equal(
		await codeOf(() => buildStickerPack(request(), { upload: { uploadMedia: revoked(() => {}) } })),
		'sticker-pack/invalid-request'
	)
})

test('fix1405: a revoked convert port reads as no conversion port', async () => {
	// Amended batch 3.1.7 (suite koordinator): fix2348 judges
	// the ports record for definitive failure fields before
	// liveness, and a revoked proxy reads definitive there,
	// so the verdict is now invalid-request, not
	// invalid-sticker.
	const nonWebP = { ...request(), stickers: [{ bytes: new Uint8Array([1, 2, 3, 4]) }], cover: new Uint8Array([5, 6, 7, 8]) }
	assert.equal(
		await codeOf(() => buildStickerPack(nonWebP, { upload: fakeUpload(), convert: revoked(() => {}) })),
		'sticker-pack/invalid-request'
	)
})

test('fix1405: revoked ports, cover and ZIP shapes refuse structurally, never raw', async () => {
	assert.equal(await codeOf(() => buildStickerPack(request(), revoked({}))), 'sticker-pack/invalid-request')
	assert.equal(
		await codeOf(() => buildStickerPack({ ...request(), cover: revoked(new Uint8Array(4)) }, { upload: fakeUpload() })),
		'sticker-pack/invalid-request'
	)
	assert.throws(
		() => buildStoredZip([{ name: 'a.webp', bytes: revoked(new Uint8Array(4)) }]),
		(err) => err.code === 'sticker-pack/invalid-zip'
	)
	assert.throws(() => buildStoredZip(revoked([])), (err) => err.code === 'sticker-pack/invalid-zip')
})

test('fix1405 control: live ports still build the pack', async () => {
	const pack = await buildStickerPack(request(), { upload: fakeUpload() })
	assert.equal(pack.stickers.length, 1)
	assert.ok(pack.fileLength > 0)
})
