// fix1976 (HB-982 addendum 222): writeWebpExif copied the
// EXIF whole before the document cap was judged over the
// copy. The cap is judged from the intrinsic length
// before any copy now. The trial measures the arrayBuffers
// delta the verdict costs. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { buildStickerExifPayload, writeWebpExif } from '../dist/esm/services/sticker-exif.js'

const MIB = 1024 * 1024
const WEBP = new Uint8Array(
	Buffer.from('524946461c000000574542505650384c0f0000002f09c002000000000000000000000000', 'hex')
)
const arrayBuffers = () => process.memoryUsage().arrayBuffers
const settleGc = () => {
	if (typeof globalThis.gc === 'function') {
		globalThis.gc()
	}
}

test('fix1976: an over-cap EXIF is refused without copying it', () => {
	const oversize = new Uint8Array(64 * MIB).fill(7)
	settleGc()
	const before = arrayBuffers()
	assert.throws(
		() => writeWebpExif(WEBP, oversize),
		(err) => err.code === 'service/invalid-request'
	)
	const delta = arrayBuffers() - before
	assert.ok(delta < 16 * MIB, `arrayBuffers delta ${delta} suggests the oversize EXIF was copied`)
})

test('fix1976 control: a small lawful EXIF still writes', () => {
	const payload = buildStickerExifPayload({ packName: 'Pack', packPublisher: 'Pub' })
	const written = writeWebpExif(WEBP, payload)
	assert.ok(written.length > WEBP.length)
})
