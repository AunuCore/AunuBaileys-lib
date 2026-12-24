// fix2288 (HB-957 addendum 19): lawful audio or WebP bytes
// carrying a definitive refusal field still hashed and took
// a sound-sha256 stamp. Both now refuse
// service/invalid-request, the error-only verdict; empty
// refusal fields stay lawful. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { computeSoundSha256, stampSoundSha256IntoWebP } from '../dist/esm/services/sound-sticker.js'
import { readSoundSha256FromWebP } from '../dist/esm/services/sticker-exif.js'

const WEBP = new Uint8Array(Buffer.from('524946461c000000574542505650384c0f0000002f09c002000000000000000000000000', 'hex'))
const AUDIO = new TextEncoder().encode('sound-sticker-audio-bytes')
const hasCode = (code) => (err) => err && err.code === code
const withRefusal = (bytes, refusal) => Object.assign(new Uint8Array(bytes), refusal)

test('fix2288 control: clean and empty-refusal bytes hash and stamp', () => {
	for (const refusal of [{}, { error: '', errors: [], acknowledged: true }, { error: 0 }]) {
		const hash = computeSoundSha256(withRefusal(AUDIO, refusal))
		assert.match(hash, /^[0-9a-f]{64}$/)
		const stamped = stampSoundSha256IntoWebP(withRefusal(WEBP, refusal), hash)
		assert.equal(readSoundSha256FromWebP(stamped), hash)
	}
})

test('fix2288: definitive audio and WebP bytes refuse', () => {
	const hash = computeSoundSha256(AUDIO)
	for (const refusal of [{ error: 'read failed' }, { acknowledged: false }, { errors: [{ message: 'read failed' }] }]) {
		assert.throws(() => computeSoundSha256(withRefusal(AUDIO, refusal)), hasCode('service/invalid-request'))
		assert.throws(() => stampSoundSha256IntoWebP(withRefusal(WEBP, refusal), hash), hasCode('service/invalid-request'))
	}
})

test('fix2288 contrast: error-only input keeps the invalid-request verdict', () => {
	assert.throws(() => computeSoundSha256({ error: 'read failed' }), hasCode('service/invalid-request'))
	assert.throws(() => stampSoundSha256IntoWebP({ error: 'read failed' }, 'a'.repeat(64)), hasCode('service/invalid-request'))
})
