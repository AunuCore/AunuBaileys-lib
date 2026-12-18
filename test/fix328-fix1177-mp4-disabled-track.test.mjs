// fix328-fix1177 — batch 3.0.28 item 11 (HB-1073 addendum 17):
// mp4TkhdDimensions never judged the tkhd flags, so a
// track with track_enabled=0 — presented by no player —
// contributed video dimensions and shadowed an enabled
// track behind it. A disabled track now contributes no
// dimensions. Trials fail without the fix; controls pin
// first-complete-wins among enabled tracks.

import assert from 'node:assert/strict'
import test from 'node:test'

import { computeVideoMetadata } from '../dist/esm/services/media-inspect.js'

const cat = (...parts) => {
	const total = parts.reduce((sum, part) => sum + part.length, 0)
	const out = new Uint8Array(total)
	let offset = 0
	for (const part of parts) {
		out.set(part, offset)
		offset += part.length
	}

	return out
}

const u32 = (value) => new Uint8Array([(value >>> 24) & 255, (value >>> 16) & 255, (value >>> 8) & 255, value & 255])
const box = (type, payload) => cat(u32(8 + payload.length), new TextEncoder().encode(type), payload)
const mvhd = () => {
	const payload = new Uint8Array(100)
	payload.set(u32(1000), 12)
	payload.set(u32(5000), 16)
	return box('mvhd', payload)
}
const tkhd = (width, height, flags = 1) => {
	const payload = new Uint8Array(92)
	payload[3] = flags & 255
	payload.set(u32(width << 16), 76)
	payload.set(u32(height << 16), 80)
	return box('tkhd', payload)
}
const hdlr = (handler) => {
	const payload = new Uint8Array(24)
	payload.set(new TextEncoder().encode(handler), 8)
	return box('hdlr', payload)
}
const trak = (width, height, handler, flags = 1) => box('trak', cat(tkhd(width, height, flags), box('mdia', hdlr(handler))))
const mp4 = (...traks) => cat(box('ftyp', new TextEncoder().encode('isom0000')), box('moov', cat(mvhd(), ...traks)))

test('fix1177: a disabled first track does not shadow the enabled track', () => {
	const metadata = computeVideoMetadata(mp4(trak(320, 240, 'vide', 0), trak(1920, 1080, 'vide', 1)))
	assert.equal(metadata?.width, 1920)
	assert.equal(metadata?.height, 1080)
})

test('fix1177: a disabled-only video track stamps no dimensions', () => {
	const metadata = computeVideoMetadata(mp4(trak(320, 240, 'vide', 0)))
	assert.equal(metadata?.width, undefined)
	assert.equal(metadata?.height, undefined)
})

test('fix1177 control: the first enabled track still wins', () => {
	const metadata = computeVideoMetadata(mp4(trak(320, 240, 'vide', 1), trak(1920, 1080, 'vide', 1)))
	assert.equal(metadata?.width, 320)
	assert.equal(metadata?.height, 240)
})
