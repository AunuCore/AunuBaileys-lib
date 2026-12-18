// fix328-fix1351 — batch 3.0.28 feature-fix (HB-1043
// addendum 47, run-3010 hunt): the sticker-pack builder
// awaited its host ports unbounded, let raw port errors
// escape without a code, and read the clock after the
// pack upload (a throwing clock orphaned the blob).
// Port awaits are now bounded, failures structured,
// and the clock is judged before the first upload.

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

const webp = () => {
	const data = new Uint8Array(6)
	data[0] = 0x2f
	new DataView(data.buffer).setUint32(1, 7 | (7 << 14), true)
	const chunk = chunkBytes('VP8L', data)
	const out = new Uint8Array(12 + chunk.length)
	out.set([0x52, 0x49, 0x46, 0x46], 0)
	new DataView(out.buffer).setUint32(4, 4 + chunk.length, true)
	out.set([0x57, 0x45, 0x42, 0x50], 8)
	out.set(chunk, 12)
	return out
}

const sha256 = (bytes) => new Uint8Array(createHash('sha256').update(bytes).digest())

const goodUpload = (calls) => ({
	uploadMedia: async (bytes, options) => {
		calls.push(options.mediaType)
		const key = options.mediaKey ?? new Uint8Array(32).fill(9)
		return {
			directPath: `/v/${options.mediaType}`,
			url: 'https://example.invalid/x',
			mediaKey: key,
			fileSha256: sha256(bytes),
			fileEncSha256: computeMediaEncSha256(key, options.mediaType, bytes)
		}
	}
})

const request = () => ({ name: 'P', publisher: 'Q', stickers: [{ bytes: webp() }], cover: webp() })

const hasCode = (code) => (err) => err instanceof KernelError && err.code === code

test('fix1351: a convert port that never settles times out structured', async () => {
	await assert.rejects(
		buildStickerPack(
			{ name: 'P', publisher: 'Q', stickers: [{ bytes: new Uint8Array([1]) }], cover: new Uint8Array([2]) },
			{ upload: goodUpload([]), convert: () => new Promise(() => {}), portTimeoutMs: 50 }
		),
		hasCode('sticker-pack/port-timeout')
	)
})

test('fix1351: a raw upload failure surfaces with a sticker-pack code', async () => {
	await assert.rejects(
		buildStickerPack(request(), {
			upload: {
				uploadMedia: async () => {
					throw new Error('boom-upload')
				}
			}
		}),
		hasCode('sticker-pack/port-failed')
	)
})

test('fix1351: a throwing clock refuses before any upload', async () => {
	const calls = []
	await assert.rejects(
		buildStickerPack(request(), {
			upload: goodUpload(calls),
			nowSeconds: () => {
				throw new Error('boom-clock')
			}
		}),
		hasCode('sticker-pack/port-failed')
	)
	assert.equal(calls.length, 0, 'no blob was orphaned')
})

test('fix1351: an out-of-domain clock refuses before any upload', async () => {
	const calls = []
	await assert.rejects(buildStickerPack(request(), { upload: goodUpload(calls), nowSeconds: () => Number.NaN }), hasCode('sticker-pack/invalid-request'))
	assert.equal(calls.length, 0)
})

test('fix1351 control: the happy path still builds', async () => {
	const input = await buildStickerPack(request(), { upload: goodUpload([]), nowSeconds: () => 1893456000 })
	assert.equal(input.mediaKeyTimestamp, 1893456000)
})
