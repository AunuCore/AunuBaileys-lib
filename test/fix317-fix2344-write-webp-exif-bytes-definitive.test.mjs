// fix2344 (HB-957 addendum 22): lawful WebP bytes, or
// lawful EXIF chunk bytes, carrying a definitive refusal
// field were still judged a WebP buffer and stamped. The
// predicate now answers false and the writer refuses
// service/invalid-request, the error-only verdicts; empty
// refusal fields stay lawful. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { buildStickerExifPayload, isWebPBuffer, writeWebpExif } from '../dist/esm/services/sticker-exif.js'

const WEBP = new Uint8Array(Buffer.from('524946461c000000574542505650384c0f0000002f09c002000000000000000000000000', 'hex'))
const hasCode = (code) => (err) => err && err.code === code
const marked = (bytes, refusal) => Object.assign(new Uint8Array(bytes), refusal)

test('fix2344 control: clean and empty-refusal bytes judge and stamp', () => {
	for (const refusal of [{}, { error: '', errors: [], acknowledged: true }, { error: 0 }]) {
		const webp = marked(WEBP, refusal)
		const exif = marked(buildStickerExifPayload({ packName: 'P' }), refusal)
		assert.equal(isWebPBuffer(webp), true)
		assert.ok(writeWebpExif(webp, exif).length > WEBP.length)
	}
})

test('fix2344: definitive WebP bytes are not a WebP buffer and refuse the write', () => {
	for (const refusal of [{ error: 'bytes failed' }, { acknowledged: false }, { errors: [{ message: 'bytes failed' }] }]) {
		const webp = marked(WEBP, refusal)
		assert.equal(isWebPBuffer(webp), false)
		assert.throws(() => writeWebpExif(webp, buildStickerExifPayload({ packName: 'P' })), hasCode('service/invalid-request'))
	}
})

test('fix2344: definitive EXIF bytes refuse the write', () => {
	for (const refusal of [{ error: 'exif failed' }, { acknowledged: false }]) {
		const exif = marked(buildStickerExifPayload({ packName: 'P' }), refusal)
		assert.throws(() => writeWebpExif(WEBP, exif), hasCode('service/invalid-request'))
	}
})

test('fix2344 contrast: error-only bytes keep the false / invalid-request verdicts', () => {
	assert.equal(isWebPBuffer({ error: 'bytes failed' }), false)
	assert.throws(() => writeWebpExif(WEBP, { error: 'exif failed' }), hasCode('service/invalid-request'))
})
