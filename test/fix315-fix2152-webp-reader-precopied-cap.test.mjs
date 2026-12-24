// fix2152 (HB-982 addendum 256): the WebP reader copied
// its whole input before the first RIFF verdict. The
// intrinsic length now caps the reader at the metadata
// class's 64 MiB before any copy — the sticker surfaces
// cap their own inputs at 5 MiB before calling, and the
// canvas probe also serves plain image bytes. Fully
// offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import {
	readStickerExifFromWebP,
	readWebpChunks,
	webpCanvasSize,
	webpIsAnimated
} from '../dist/esm/services/sticker-exif.js'

const CAP = 64 * 1024 * 1024
const WEBP = new Uint8Array(
	Buffer.from('524946461c000000574542505650384c0f0000002f09c002000000000000000000000000', 'hex')
)
const hasCode = (code) => (err) => err && err.code === code

test('fix2152: an input past the cap reads as no WebP on every reader, before any copy', () => {
	const oversize = new Uint8Array(CAP + 1)
	oversize.set(WEBP, 0)
	assert.equal(webpCanvasSize(oversize), undefined)
	assert.equal(webpIsAnimated(oversize), false)
	assert.equal(readStickerExifFromWebP(oversize), undefined)
	assert.throws(() => readWebpChunks(oversize), hasCode('service/invalid-request'))
})

test('fix2152 control: a small WebP still probes and chunks', () => {
	const size = webpCanvasSize(WEBP)
	assert.ok(size !== undefined && size.width >= 1 && size.height >= 1)
	assert.equal(webpIsAnimated(WEBP), false)
	const chunks = readWebpChunks(WEBP)
	assert.deepEqual(
		chunks.map((chunk) => chunk.fourCC),
		['VP8L']
	)
})

test('fix2152 control: a WebP past the sticker cap but under the reader cap still probes', () => {
	// Pad the fixture with a FREE chunk past 5 MiB: the
	// sticker surfaces refuse this size themselves, but
	// the shared reader (which also serves image bytes)
	// must not.
	const padData = 6 * 1024 * 1024
	const padded = new Uint8Array(WEBP.length + 8 + padData)
	padded.set(WEBP, 0)
	const freeAt = WEBP.length
	padded.set([...'FREE'].map((c) => c.charCodeAt(0)), freeAt)
	new DataView(padded.buffer).setUint32(freeAt + 4, padData, true)
	new DataView(padded.buffer).setUint32(4, padded.length - 8, true)
	const size = webpCanvasSize(padded)
	assert.ok(size !== undefined && size.width >= 1, 'a lawful large image still probes its canvas')
})
