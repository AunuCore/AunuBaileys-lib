// fix2291 (HB-975 addendum 101): a lawful PhotoReactions
// upload/send/convert/sleep/now function carrying a
// definitive refusal field was accepted and bound at
// construction. Each now refuses
// runtime/photo-reaction-invalid-options, the error-only
// verdict; empty refusal fields stay lawful. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { PhotoReactions } from '../dist/esm/services/photo-reactions.js'

const hasCode = (code) => (err) => err && err.code === code
const makeOptions = () => ({
	upload: async () => ({ url: 'https://mmg.whatsapp.net/sticker.webp' }),
	send: async () => {},
	convertToSticker: async (bytes) => bytes,
	sleep: async () => {},
	now: () => 1_700_000_000_000
})

test('fix2291 control: clean and empty-refusal port functions construct', () => {
	for (const refusal of [{}, { error: '', errors: [], acknowledged: true }, { error: 0 }]) {
		const options = makeOptions()
		for (const key of Object.keys(options)) {
			options[key] = Object.assign(options[key], refusal)
		}
		const reactions = new PhotoReactions(options)
		assert.equal(reactions.cachedUploads, 0)
		reactions.dispose()
	}
})

test('fix2291: definitive port functions refuse construction', () => {
	for (const key of ['upload', 'send', 'convertToSticker', 'sleep', 'now']) {
		for (const refusal of [{ error: 'port failed' }, { acknowledged: false }]) {
			const options = makeOptions()
			options[key] = Object.assign(options[key], refusal)
			assert.throws(() => new PhotoReactions(options), hasCode('runtime/photo-reaction-invalid-options'))
		}
	}
})

test('fix2291 contrast: error-only ports keep the invalid-options verdict', () => {
	const options = makeOptions()
	options.upload = { error: 'port failed' }
	assert.throws(() => new PhotoReactions(options), hasCode('runtime/photo-reaction-invalid-options'))
})
