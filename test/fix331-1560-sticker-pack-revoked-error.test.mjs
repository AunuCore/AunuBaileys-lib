// fix331-fix1560 — batch 3.0.31 (HB-1004 addendum 363,
// run-3069): three sticker-pack catches tested thrown
// values with a bare instanceof KernelError — a revoked
// proxy thrown by an accessor or port made the instanceof
// itself throw a raw TypeError, breaking the structured
// verdicts (and turning the soft thumbnail failure
// fatal). A guarded isKernelError probe, mirroring the
// sibling media surfaces, now serves all three sites.
// Fully offline.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { computeMediaEncSha256 } from '../dist/esm/services/media.js'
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

const vp8lWebP = (w = 8, h = 8) => {
	const bits = (w - 1) | ((h - 1) << 14)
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

const sha256 = (b) => new Uint8Array(createHash('sha256').update(b).digest())
const KEY = new Uint8Array(32).fill(9)
const fakeUpload = () => ({
	uploadMedia: async (bytes, options) => {
		const key = options.mediaKey ?? KEY
		return {
			directPath: `/v/${options.mediaType}`,
			url: 'https://example.invalid/x',
			mediaKey: key,
			fileSha256: sha256(bytes),
			fileEncSha256: computeMediaEncSha256(key, options.mediaType, bytes)
		}
	}
})

const baseReq = (over = {}) => ({
	name: 'Pack',
	publisher: 'Pub',
	stickerPackId: 'PACK1',
	stickers: [{ bytes: vp8lWebP(8, 8), emojis: ['x'] }],
	cover: vp8lWebP(4, 4),
	...over
})

const revoked = () => {
	const r = Proxy.revocable({}, {})
	r.revoke()
	return r.proxy
}

const hasCode = (code) => (err) => err instanceof KernelError && err.code === code

test('fix1560: a request getter throwing a revoked proxy answers the structured invalid-request', async () => {
	const req = baseReq()
	Object.defineProperty(req, 'name', {
		get() {
			throw revoked()
		}
	})
	await assert.rejects(buildStickerPack(req, { upload: fakeUpload() }), hasCode('sticker-pack/invalid-request'))
})

test('fix1560: a thumbnail height getter throwing a revoked proxy stays a soft thumbnail failure', async () => {
	const input = await buildStickerPack(baseReq(), {
		upload: fakeUpload(),
		thumbnail: async () => ({
			bytes: vp8lWebP(4, 4),
			get height() {
				throw revoked()
			},
			width: 4
		})
	})
	assert.equal(input.thumbnailDirectPath, undefined)
	assert.equal(input.thumbnailHeight, undefined)
})

test('fix1560: an upload port rejecting a revoked proxy answers the structured port-failed', async () => {
	const up = {
		uploadMedia: async () => {
			throw revoked()
		}
	}
	await assert.rejects(buildStickerPack(baseReq(), { upload: up }), hasCode('sticker-pack/port-failed'))
})

test('fix1560 control: a genuine KernelError from the port keeps its code', async () => {
	const up = {
		uploadMedia: async () => {
			throw new KernelError('sticker-pack/port-timeout', 'slow port', {})
		}
	}
	await assert.rejects(buildStickerPack(baseReq(), { upload: up }), hasCode('sticker-pack/port-timeout'))
})
