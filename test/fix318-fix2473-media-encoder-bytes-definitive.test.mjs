// fix2473 (HB-982 addendum 269): lawful media bytes
// (mediaKey, fileSha256, jpegThumbnail, waveform) carrying
// the definitive failure fields still encoded into a
// send-ready proto although the byte read was stated
// failed. The shared byte gate now refuses them with
// content/invalid-bytes, the verdict malformed bytes
// already take there. Offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { buildMessageProto } from '../dist/esm/services/message-proto.js'

const withFields = (bytes, fields) => Object.assign(new Uint8Array(bytes), fields)
const JPEG = new Uint8Array([
	0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x10, 0x00, 0x10, 0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01, 0xff, 0xd9
])
const image = (extra = {}) => ({
	image: {
		url: 'https://mmg.whatsapp.net/v/t62/aaa.enc',
		mimetype: 'image/jpeg',
		fileSha256: new Uint8Array(32).fill(1),
		mediaKey: new Uint8Array(32).fill(2),
		directPath: '/v/t62/aaa.enc',
		...extra
	}
})
const audio = (extra = {}) => ({
	audio: {
		url: 'https://mmg.whatsapp.net/v/a1',
		mimetype: 'audio/ogg; codecs=opus',
		fileSha256: new Uint8Array(32).fill(1),
		mediaKey: new Uint8Array(32).fill(2),
		...extra
	}
})

test('fix2473 control: lawful media bytes encode, empty spellings stay non-definitive', () => {
	assert.ok(buildMessageProto(image({ jpegThumbnail: JPEG })).length > 0)
	assert.ok(buildMessageProto(image({ mediaKey: withFields(new Uint8Array(32).fill(2), { error: '', errors: [], acknowledged: true }) })).length > 0)
	assert.ok(buildMessageProto(audio({ waveform: new Uint8Array(64).fill(7) })).length > 0)
})

for (const [label, build] of [
	['mediaKey with an error field', () => buildMessageProto(image({ mediaKey: withFields(new Uint8Array(32).fill(2), { error: 'read failed' }) }))],
	['fileSha256 with acknowledged false', () => buildMessageProto(image({ fileSha256: withFields(new Uint8Array(32).fill(1), { acknowledged: false }) }))],
	['jpegThumbnail with errors', () => buildMessageProto(image({ jpegThumbnail: withFields(JPEG, { errors: ['read failed'] }) }))],
	['waveform with an error field', () => buildMessageProto(audio({ waveform: withFields(new Uint8Array(64).fill(7), { error: 'read failed' }) }))],
	['messageSecret option with an error field', () => buildMessageProto({ text: 'halo' }, { messageSecret: withFields(new Uint8Array(32).fill(3), { error: 'read failed' }) })]
]) {
	test(`fix2473: ${label} refuses content/invalid-bytes`, () => {
		assert.throws(build, (err) => err.code === 'content/invalid-bytes')
	})
}

test('fix2473 contrast: error-only image content refuses content/invalid-string', () => {
	assert.throws(() => buildMessageProto({ image: { error: 'read failed' } }), (err) => err.code === 'content/invalid-string')
})
