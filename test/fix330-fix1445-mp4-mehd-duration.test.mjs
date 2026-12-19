// fix1445 (HB-1073 addendum 24): a fragmented MP4 carries
// mvhd duration 0 lawfully and its total duration in
// mvex/mehd fragment_duration (mvhd timescale units). The
// computation read only mvhd, so an fMP4 stamped dimensions
// but no seconds although its bytes proved the duration.
// mehd now answers as the fallback when mvhd proves no
// duration; a proving mvhd still wins. Trials fail without
// the fix; controls pin the mvhd verdicts.

import assert from 'node:assert/strict'
import test from 'node:test'

import { computeMediaMetadata, computeVideoMetadata } from '../dist/esm/services/media-inspect.js'

const u32be = (n) => new Uint8Array([(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff])
const u64be = (n) => {
	const out = new Uint8Array(8)
	new DataView(out.buffer).setBigUint64(0, BigInt(n), false)
	return out
}

const box = (type, payload) => {
	const out = new Uint8Array(8 + payload.length)
	out.set(u32be(out.length), 0)
	out.set(new TextEncoder().encode(type), 4)
	out.set(payload, 8)
	return out
}

const concat = (...parts) => {
	const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
	let at = 0
	for (const p of parts) {
		out.set(p, at)
		at += p.length
	}

	return out
}

const mvhdV0 = (timescale, duration) => {
	const payload = new Uint8Array(20)
	payload.set(u32be(timescale), 12)
	payload.set(u32be(duration), 16)
	return box('mvhd', payload)
}

const mvhdV1 = (timescale, duration) => {
	const payload = new Uint8Array(32)
	payload[0] = 1
	payload.set(u32be(timescale), 20)
	payload.set(u64be(duration), 24)
	return box('mvhd', payload)
}

const mehdV0 = (fragmentDuration) => {
	const payload = new Uint8Array(8)
	payload.set(u32be(fragmentDuration), 4)
	return box('mehd', payload)
}

const mehdV1 = (fragmentDuration) => {
	const payload = new Uint8Array(12)
	payload[0] = 1
	payload.set(u64be(fragmentDuration), 4)
	return box('mehd', payload)
}

const tkhd = (width, height) => {
	const payload = new Uint8Array(84)
	payload[3] = 1
	payload.set(u32be(width * 65536), 76)
	payload.set(u32be(height * 65536), 80)
	return box('tkhd', payload)
}

const hdlr = (handler) => {
	const payload = new Uint8Array(24)
	payload.set(new TextEncoder().encode(handler), 8)
	return box('hdlr', payload)
}

const trak = () => box('trak', concat(tkhd(320, 240), box('mdia', hdlr('vide'))))

const mp4 = (...moovChildren) =>
	concat(box('ftyp', new TextEncoder().encode('isom0000isom')), box('moov', concat(...moovChildren)))

test('fix1445: an fMP4 with mvhd duration 0 stamps the mehd duration', () => {
	const bytes = mp4(mvhdV0(1000, 0), trak(), box('mvex', mehdV0(9000)))
	const meta = computeMediaMetadata(bytes)
	assert.equal(meta.seconds, 9)
	assert.equal(meta.durationSeconds, 9)
	assert.equal(meta.width, 320)
	assert.equal(meta.height, 240)
	const video = computeVideoMetadata(bytes)
	assert.equal(video.seconds, 9)
})

test('fix1445: a version-1 mehd carries a 64-bit fragment duration', () => {
	const bytes = mp4(mvhdV1(600, 0), trak(), box('mvex', mehdV1(3000)))
	const meta = computeMediaMetadata(bytes)
	assert.equal(meta.seconds, 5)
	assert.equal(meta.durationSeconds, 5)
})

test('fix1445: mehd answers even when mvex precedes the track', () => {
	const bytes = mp4(mvhdV0(1000, 0), box('mvex', mehdV0(2500)), trak())
	const meta = computeMediaMetadata(bytes)
	assert.equal(meta.seconds, 3, 'the exact 2.5s stamps rounded up, never understated')
	assert.equal(meta.durationSeconds, 2.5)
})

test('fix1445 control: a proving mvhd wins over mehd', () => {
	const bytes = mp4(mvhdV0(1000, 7000), trak(), box('mvex', mehdV0(9000)))
	const meta = computeMediaMetadata(bytes)
	assert.equal(meta.seconds, 7, 'first complete wins: the mvhd duration stands')
	assert.equal(meta.durationSeconds, 7)
})

test('fix1445 control: mehd duration 0 proves nothing', () => {
	const bytes = mp4(mvhdV0(1000, 0), trak(), box('mvex', mehdV0(0)))
	const meta = computeMediaMetadata(bytes)
	assert.equal(meta.seconds, undefined)
	assert.equal(meta.width, 320, 'the dimensions verdict is untouched')
})

test('fix1445 control: without an mvhd timescale mehd cannot convert', () => {
	const bytes = mp4(trak(), box('mvex', mehdV0(9000)))
	const meta = computeMediaMetadata(bytes)
	assert.equal(meta.seconds, undefined, 'fragment_duration is denominated in the mvhd timescale')
	assert.equal(meta.width, 320)
})

test('fix1445 control: a malformed mehd proves nothing and breaks nothing', () => {
	const shortMehd = box('mehd', new Uint8Array(4))
	const bytes = mp4(mvhdV0(1000, 0), trak(), box('mvex', shortMehd))
	const meta = computeMediaMetadata(bytes)
	assert.equal(meta.seconds, undefined)
	assert.equal(meta.width, 320)
})
