// fix2289 (HB-957 addendum 20): lawful WebP bytes carrying
// a definitive refusal field still surfaced pack metadata
// and the sound-sha256 on the read side. The EXIF read gate
// now yields undefined, the error-only verdict; empty
// refusal fields stay lawful. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { readSoundSha256FromWebP, readStickerExifFromWebP, readWebpExifData, writeStickerExifToWebP } from '../dist/esm/services/sticker-exif.js'

const WEBP = new Uint8Array(Buffer.from('524946461c000000574542505650384c0f0000002f09c002000000000000000000000000', 'hex'))
const HASH = 'cd6b559f'.repeat(8)
const stamped = () => writeStickerExifToWebP(WEBP, { packName: 'P', soundSha256: HASH })
const withRefusal = (bytes, refusal) => Object.assign(new Uint8Array(bytes), refusal)

test('fix2289 control: clean and empty-refusal bytes surface metadata', () => {
	for (const refusal of [{}, { error: '', errors: [], acknowledged: true }, { error: 0 }]) {
		const bytes = withRefusal(stamped(), refusal)
		assert.ok(readWebpExifData(bytes).length > 0)
		assert.equal(readStickerExifFromWebP(bytes)?.packName, 'P')
		assert.equal(readSoundSha256FromWebP(bytes), HASH)
	}
})

test('fix2289: definitive bytes read as no metadata', () => {
	for (const refusal of [{ error: 'read failed' }, { acknowledged: false }, { errors: [{ message: 'read failed' }] }]) {
		const bytes = withRefusal(stamped(), refusal)
		assert.equal(readWebpExifData(bytes), undefined)
		assert.equal(readStickerExifFromWebP(bytes), undefined)
		assert.equal(readSoundSha256FromWebP(bytes), undefined)
	}
})

test('fix2289 contrast: error-only input already reads as no metadata', () => {
	assert.equal(readWebpExifData({ error: 'read failed' }), undefined)
	assert.equal(readStickerExifFromWebP({ error: 'read failed' }), undefined)
	assert.equal(readSoundSha256FromWebP({ error: 'read failed' }), undefined)
})
