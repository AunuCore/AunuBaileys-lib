// fix2402 (HB-957 addendum 26): a lawful buildExifChunkData
// document — or a nested record/array inside it — carrying
// a definitive refusal field was issued as an EXIF chunk,
// the refusal field serialised into it. Each now refuses
// service/invalid-request; empty refusal fields stay
// lawful and serialise as before. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { buildExifChunkData } from '../dist/esm/services/sticker-exif.js'

const hasCode = (code) => (err) => err && err.code === code
const payloadOf = (chunk) => JSON.parse(new TextDecoder().decode(chunk.subarray(26)))

test('fix2402 control: clean and empty-refusal documents still build', () => {
	for (const refusal of [{}, { error: '', errors: [], acknowledged: true }, { error: 0 }]) {
		const chunk = buildExifChunkData({ 'sticker-pack-name': 'P', ...refusal })
		assert.equal(payloadOf(chunk)['sticker-pack-name'], 'P')
		const nested = buildExifChunkData({
			'sticker-pack-name': 'P',
			emojis: Object.assign(['x'], refusal),
			meta: { note: 'n', ...refusal }
		})
		assert.equal(payloadOf(nested)['sticker-pack-name'], 'P')
	}
})

test('fix2402: a definitive document refuses invalid-request', () => {
	for (const refusal of [{ error: 'document failed' }, { acknowledged: false }, { errors: [{ message: 'document failed' }] }]) {
		assert.throws(
			() => buildExifChunkData({ 'sticker-pack-name': 'P', ...refusal }),
			hasCode('service/invalid-request')
		)
	}
})

test('fix2402: a definitive nested record or array refuses invalid-request', () => {
	for (const refusal of [{ error: 'nested failed' }, { acknowledged: false }]) {
		assert.throws(
			() => buildExifChunkData({ 'sticker-pack-name': 'P', meta: { note: 'n', ...refusal } }),
			hasCode('service/invalid-request')
		)
		assert.throws(
			() => buildExifChunkData({ 'sticker-pack-name': 'P', emojis: Object.assign(['x'], refusal) }),
			hasCode('service/invalid-request')
		)
		assert.throws(
			() => buildExifChunkData({ 'sticker-pack-name': 'P', trail: [{ note: 'n', ...refusal }] }),
			hasCode('service/invalid-request')
		)
	}
})

test('fix2402 contrast: an error-only document now takes the same invalid-request verdict', () => {
	assert.throws(() => buildExifChunkData({ error: 'document failed' }), hasCode('service/invalid-request'))
})
