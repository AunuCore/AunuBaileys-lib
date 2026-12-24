// fix2235 (HB-957 addendum 17): WebP bytes carrying a
// definitive refusal field still passed sticker
// inspection, classified as a WebP, and took an EXIF pack
// stamp. Each surface now takes its own refusal verdict;
// empty refusal fields stay lawful. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { isWebp } from '../dist/esm/services/photo-reactions.js'
import { readStickerExifFromWebP, writeStickerExifToWebP } from '../dist/esm/services/sticker-exif.js'
import { inspectStickerWebp } from '../dist/esm/services/sticker.js'

const WEBP = new Uint8Array(
	Buffer.from('524946461c000000574542505650384c0f0000002f09c002000000000000000000000000', 'hex')
)
const withRefusal = (bytes, refusal) => {
	const refused = new Uint8Array(bytes)
	Object.assign(refused, refusal)
	return refused
}
const hasCode = (code) => (err) => err && err.code === code

for (const [label, refusal] of [
	['error', { error: 'read failed' }],
	['acknowledged-false', { acknowledged: false }],
	['errors-envelope', { errors: [{ message: 'read failed' }] }]
]) {
	test(`fix2235: WebP bytes with ${label} refuse inspection, classification, and EXIF write`, () => {
		const refused = withRefusal(WEBP, refusal)
		assert.throws(() => inspectStickerWebp(refused), hasCode('service/invalid-request'))
		assert.equal(isWebp(refused), false)
		assert.throws(() => writeStickerExifToWebP(refused, { packName: 'P' }), hasCode('service/invalid-request'))
	})
}

test('fix2235 contrast: error-only input keeps each refusal verdict', () => {
	assert.throws(() => inspectStickerWebp({ error: 'read failed' }), hasCode('service/invalid-request'))
	assert.equal(isWebp({ error: 'read failed' }), false)
	assert.throws(() => writeStickerExifToWebP({ error: 'read failed' }, { packName: 'P' }), hasCode('service/invalid-request'))
})

test('fix2235 control: clean and empty-refusal WebP bytes still inspect, classify, and stamp', () => {
	for (const refusal of [{}, { error: '', errors: [], acknowledged: true }]) {
		const bytes = withRefusal(WEBP, refusal)
		assert.deepEqual(inspectStickerWebp(bytes), { width: 10, height: 12, isAnimated: false })
		assert.equal(isWebp(bytes), true)
		const stamped = writeStickerExifToWebP(bytes, { packName: 'P' })
		assert.equal(readStickerExifFromWebP(stamped)?.packName, 'P')
	}
})
