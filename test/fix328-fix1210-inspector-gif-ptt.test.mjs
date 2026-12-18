// fix328-fix1210 — HB-984 addendum 9: the media
// classifier mapped videoMessage to 'video' and
// audioMessage to 'audio' without reading their flags,
// so a regular gif (gifPlayback) classified as video
// and a voice note (ptt) as audio — 'ptt' was
// unreachable — while the instant path classified the
// same gifPlayback flag as 'gif'. Regular candidates
// now take the same guarded flag read.

import assert from 'node:assert/strict'
import test from 'node:test'

import { getMediaType, inspectMediaDownload } from '../dist/esm/services/media-inspect.js'

const completeMedia = (mimetype) => ({
	mediaKey: new Uint8Array(32).fill(0x33),
	directPath: '/v/t62.7118-24/abc123',
	fileSha256: new Uint8Array(32).fill(0x11),
	fileEncSha256: new Uint8Array(32).fill(0x22),
	mimetype
})

test('HB-984 add. 9: a gifPlayback videoMessage classifies as gif', () => {
	const input = { videoMessage: { ...completeMedia('video/mp4'), gifPlayback: true } }
	const verdict = inspectMediaDownload(input)
	assert.equal(verdict.status, 'ready')
	assert.equal(verdict.mediaType, 'gif')
	assert.equal(getMediaType(input), 'gif')
})

test('HB-984 add. 9: a ptt audioMessage classifies as ptt', () => {
	const input = { audioMessage: { ...completeMedia('audio/ogg'), ptt: true } }
	const verdict = inspectMediaDownload(input)
	assert.equal(verdict.status, 'ready')
	assert.equal(verdict.mediaType, 'ptt')
	assert.equal(getMediaType(input), 'ptt')
})

test('HB-984 add. 9: bare video/audio keys take the same flag judgement', () => {
	assert.equal(getMediaType({ video: { ...completeMedia('video/mp4'), gifPlayback: true } }), 'gif')
	assert.equal(getMediaType({ audio: { ...completeMedia('audio/ogg'), ptt: true } }), 'ptt')
})

test('HB-984 add. 9 controls: unflagged and falsely-flagged media keep their types', () => {
	assert.equal(getMediaType({ videoMessage: completeMedia('video/mp4') }), 'video')
	assert.equal(getMediaType({ audioMessage: completeMedia('audio/ogg') }), 'audio')
	assert.equal(getMediaType({ videoMessage: { ...completeMedia('video/mp4'), gifPlayback: false } }), 'video')
	assert.equal(getMediaType({ audioMessage: { ...completeMedia('audio/ogg'), ptt: false } }), 'audio')
	assert.equal(getMediaType({ videoMessage: { ...completeMedia('video/mp4'), gifPlayback: 'true' } }), 'video', 'only a boolean true flag reclassifies')
	assert.equal(getMediaType({ instantVideoMessage: { ...completeMedia('video/mp4'), gifPlayback: true } }), 'gif', 'the instant path verdict stands')
})
