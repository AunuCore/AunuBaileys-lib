// fix313-g2-media-inspect.test.mjs — HB-984 regression tests:
// inspectMediaDownload / getMediaType were blind to the parsed
// stickerAudio composite — MEDIA_KEYS holds no stickerAudio entry
// and findMedia never descended into content.stickerAudio, so a
// sound sticker whose sticker and audio halves were both fully
// keyed and located reported 'missing-media' and getMediaType
// returned undefined. findMedia now descends into stickerAudio
// and reports the first COMPLETE half, sticker before audio; a
// half counts only with a usable key (or the plaintext hash
// pair) plus a location, so an incomplete half never shadows a
// complete one and a sound sticker with no complete half stays
// 'missing-media' as before.
//
// Fully offline: pure classifier calls only.

import assert from 'node:assert/strict'
import test from 'node:test'

import { getMediaType, inspectMediaDownload } from '../dist/esm/services/media-inspect.js'

const KEY = new Uint8Array(32).fill(9)

const keyedHalf = (url, mimetype) => ({
	url,
	mimetype,
	mediaKey: KEY,
	fileSha256: new Uint8Array(32).fill(5),
	fileEncSha256: new Uint8Array(32).fill(6)
})

const keylessHalf = (url, mimetype) => ({
	url,
	mimetype,
	fileSha256: new Uint8Array(32).fill(5),
	fileEncSha256: new Uint8Array(32).fill(6)
})

const soundSticker = (sticker, audio) => ({ content: { stickerAudio: { sticker, audio } } })

test('HB-984: a sound sticker with both halves keyed and located is ready, reported as its sticker half', () => {
	const message = soundSticker(
		keyedHalf('https://mmg.whatsapp.net/mms/image/s', 'image/webp'),
		keyedHalf('https://mmg.whatsapp.net/mms/audio/a', 'audio/ogg; codecs=opus')
	)
	const result = inspectMediaDownload(message)
	assert.equal(result.status, 'ready')
	assert.equal(result.mediaType, 'sticker', 'the sticker half wins over the audio half')
	assert.equal(result.media.url, 'https://mmg.whatsapp.net/mms/image/s')
	// HB-1004 add. 8/17: byte fields are copied into the result,
	// so equality is by value, not reference.
	assert.deepEqual(result.media.mediaKey, KEY)
	assert.equal(getMediaType(message), 'sticker')
})

test('HB-984: only the audio half complete — the sound sticker is ready, reported as audio', () => {
	const message = soundSticker(
		keylessHalf('https://mmg.whatsapp.net/mms/image/s', 'image/webp'),
		keyedHalf('https://mmg.whatsapp.net/mms/audio/a', 'audio/ogg; codecs=opus')
	)
	const result = inspectMediaDownload(message)
	assert.equal(result.status, 'ready')
	assert.equal(result.mediaType, 'audio', 'the keyless sticker half does not shadow the complete audio half')
	assert.equal(result.media.url, 'https://mmg.whatsapp.net/mms/audio/a')
	assert.equal(getMediaType(message), 'audio')
})

test('HB-984: a keyed sticker half without a location does not count — the located audio half is reported', () => {
	const stickerNoLocation = keyedHalf('https://mmg.whatsapp.net/mms/image/s', 'image/webp')
	delete stickerNoLocation.url
	const message = soundSticker(stickerNoLocation, keyedHalf('https://mmg.whatsapp.net/mms/audio/a', 'audio/ogg; codecs=opus'))
	const result = inspectMediaDownload(message)
	assert.equal(result.status, 'ready')
	assert.equal(result.mediaType, 'audio')
	assert.equal(getMediaType(message), 'audio')
})

test('HB-984: no complete half — the sound sticker stays missing-media and untyped', () => {
	const message = soundSticker(
		keylessHalf('https://mmg.whatsapp.net/mms/image/s', 'image/webp'),
		keylessHalf('https://mmg.whatsapp.net/mms/audio/a', 'audio/ogg; codecs=opus')
	)
	const result = inspectMediaDownload(message)
	assert.equal(result.status, 'unavailable')
	assert.equal(result.reason, 'missing-media')
	assert.equal(getMediaType(message), undefined)
})

test('HB-984 control: top-level media classification is unchanged', () => {
	// HB-982 add. 107: complete media carries its 32-byte digest.
	const keyed = { imageMessage: { mediaKey: KEY, directPath: '/mms/image/xyz', mimetype: 'image/jpeg', fileSha256: new Uint8Array(32).fill(5) } }
	const ready = inspectMediaDownload(keyed)
	assert.equal(ready.status, 'ready')
	assert.equal(ready.mediaType, 'image')
	assert.equal(getMediaType(keyed), 'image')

	const keyless = inspectMediaDownload({ imageMessage: { directPath: '/mms/image/xyz', mimetype: 'image/jpeg' } })
	assert.equal(keyless.status, 'unavailable')
	assert.equal(keyless.reason, 'missing-media-key')
})
