// fix2343 (HB-957 addendum 21): a lawful sticker EXIF
// metadata record, or its emojis array, carrying a
// definitive refusal field still minted a payload. Both
// now refuse service/invalid-request, the error-only
// verdict; empty refusal fields stay lawful. Fully
// offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { buildStickerExifPayload } from '../dist/esm/services/sticker-exif.js'

const hasCode = (code) => (err) => err && err.code === code
const EMOJI = '\u{1F600}'

test('fix2343 control: clean and empty-refusal metadata mints a payload', () => {
	for (const refusal of [{}, { error: '', errors: [], acknowledged: true }, { error: 0 }]) {
		const payload = buildStickerExifPayload({
			packName: 'P',
			emojis: Object.assign([EMOJI], refusal),
			...refusal
		})
		assert.ok(payload.length > 0)
	}
})

test('fix2343: a definitive metadata record refuses', () => {
	for (const refusal of [{ error: 'metadata failed' }, { acknowledged: false }, { errors: [{ message: 'metadata failed' }] }]) {
		assert.throws(
			() => buildStickerExifPayload({ packName: 'P', emojis: [EMOJI], ...refusal }),
			hasCode('service/invalid-request')
		)
	}
})

test('fix2343: a definitive emojis array refuses', () => {
	for (const refusal of [{ error: 'emojis failed' }, { acknowledged: false }]) {
		assert.throws(
			() => buildStickerExifPayload({ packName: 'P', emojis: Object.assign([EMOJI], refusal) }),
			hasCode('service/invalid-request')
		)
	}
})

test('fix2343 contrast: error-only metadata keeps the invalid-request verdict', () => {
	assert.throws(() => buildStickerExifPayload({ error: 'metadata failed' }), hasCode('service/invalid-request'))
})
