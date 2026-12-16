// fix325-coord13-opus-mp3.test.mjs — COORD13 (batch 3.0.25)
//
// Item 380 (HB-1041 addendum 9): a code-0 Opus packet
//   carrying only its TOC byte (a zero-byte frame)
//   probed a full duration no decoder could play, in
//   both the plain and the self-delimiting parsers.
//   Code 0 now requires a frame of at least one byte.
// Item 381 (HB-1073 addendum 9): (a) a false first MP3
//   frame was counted once the mid-stream resync found
//   real frames behind junk — the first frame must now
//   be confirmed at its exact end; (b)
//   computeAudioDurationSeconds probed MP3 before MP4
//   while computeMediaMetadata probed MP4 first, so an
//   MP4 carrying MP3 frames in a free box answered two
//   durations. Both APIs now probe MP4 first.
//
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { computeAudioDurationSeconds, computeMediaMetadata } from '../dist/esm/services/media-inspect.js'
import { oggOpusDurationSamples, parseOggOpusPackets } from '../dist/esm/services/ogg-opus.js'

// ---- Ogg builders ------------------------------------------------------------

const OGG_CRC_TABLE = (() => {
	const table = new Uint32Array(256)
	for (let i = 0; i < 256; i++) {
		let r = (i << 24) >>> 0
		for (let j = 0; j < 8; j++) {
			r = r & 0x80000000 ? ((r << 1) ^ 0x04c11db7) >>> 0 : (r << 1) >>> 0
		}

		table[i] = r >>> 0
	}

	return table
})()

const oggCrc = (page) => {
	let crc = 0
	for (let i = 0; i < page.length; i++) {
		crc = (((crc << 8) >>> 0) ^ OGG_CRC_TABLE[((crc >>> 24) & 0xff) ^ page[i]]) >>> 0
	}

	return crc >>> 0
}

const oggPage = (headerType, granule, seq, packet) => {
	const segs = []
	let rem = packet.length
	while (rem >= 255) {
		segs.push(255)
		rem -= 255
	}

	segs.push(rem)
	const page = new Uint8Array(27 + segs.length + packet.length)
	page.set([0x4f, 0x67, 0x67, 0x53], 0)
	page[5] = headerType
	const view = new DataView(page.buffer)
	view.setBigUint64(6, BigInt(granule), true)
	view.setUint32(14, 42, true)
	view.setUint32(18, seq >>> 0, true)
	page[26] = segs.length
	page.set(segs, 27)
	page.set(packet, 27 + segs.length)
	view.setUint32(22, oggCrc(page), true)
	return page
}

const PRESKIP = 312

const opusHead = ({ channels = 1, family = 0, streams, coupled, mapping } = {}) => {
	const table = family === 1 ? [streams ?? 1, coupled ?? 0, ...(mapping ?? new Array(channels).fill(0))] : []
	const head = new Uint8Array(19 + table.length)
	head.set([...'OpusHead'].map((c) => c.charCodeAt(0)), 0)
	head[8] = 1
	head[9] = channels
	head[10] = PRESKIP & 0xff
	head[11] = (PRESKIP >> 8) & 0xff
	new DataView(head.buffer).setUint32(12, 48000, true)
	head[18] = family
	head.set(table, 19)
	return head
}

const opusTags = () => {
	const tags = new Uint8Array(16)
	tags.set([...'OpusTags'].map((c) => c.charCodeAt(0)), 0)
	return tags
}

const streamOf = (packets, granules, head = opusHead()) => {
	const pages = [oggPage(0x02, 0, 0, head), oggPage(0x00, 0, 1, opusTags())]
	packets.forEach((packet, i) => {
		pages.push(oggPage(i === packets.length - 1 ? 0x04 : 0x00, granules[i], 2 + i, packet))
	})

	const out = new Uint8Array(pages.reduce((n, p) => n + p.length, 0))
	let at = 0
	for (const p of pages) {
		out.set(p, at)
		at += p.length
	}

	return out
}

const toc = (config, code) => ((config << 3) | code) & 0xff
const CODE0 = new Uint8Array([toc(1, 0), 1, 2, 3])
const TOC_ONLY = new Uint8Array([toc(1, 0)])

// ---- item 380: zero-byte code-0 frames ----------------------------------------

test('item 380 (HB-1041 add. 9): TOC-only code-0 packets prove no duration', () => {
	const stream = streamOf([TOC_ONLY, TOC_ONLY, TOC_ONLY], [PRESKIP + 960, PRESKIP + 1920, PRESKIP + 2880])
	assert.equal(oggOpusDurationSamples(stream), undefined)
	assert.equal(computeAudioDurationSeconds(stream), undefined, 'no duration stamp is minted for undecodable audio')
})

test('item 380 (HB-1041 add. 9): one TOC-only packet among healthy ones proves no duration', () => {
	const stream = streamOf([CODE0, TOC_ONLY, CODE0], [PRESKIP + 960, PRESKIP + 1920, PRESKIP + 2880])
	assert.equal(oggOpusDurationSamples(stream), undefined)
})

test('item 380 (HB-1041 add. 9): a self-delimiting code-0 length of zero proves no duration', () => {
	const multiHead = opusHead({ channels: 2, family: 1, streams: 2, coupled: 1, mapping: [0, 1] })
	// First stream: self-delimiting code 0 with length 0; second stream: a healthy code-0 packet.
	const zeroSd = new Uint8Array([8, 0, 8, 4, 5, 6])
	assert.equal(oggOpusDurationSamples(streamOf([zeroSd], [PRESKIP + 960], multiHead)), undefined)
})

test('item 380 control: code-0 packets with frame bytes still probe their duration', () => {
	assert.equal(oggOpusDurationSamples(streamOf([CODE0], [PRESKIP + 960])), 960)
	const multiHead = opusHead({ channels: 2, family: 1, streams: 2, coupled: 1, mapping: [0, 1] })
	const multi = new Uint8Array([8, 3, 1, 2, 3, 8, 4, 5, 6])
	assert.equal(oggOpusDurationSamples(streamOf([multi], [PRESKIP + 960], multiHead)), 960)
	assert.equal(parseOggOpusPackets(streamOf([CODE0], [PRESKIP + 960])).complete, true)
})

// ---- item 381: MP3 first-frame confirmation and probe order --------------------

const mp3Frame = () => {
	const frame = new Uint8Array(417)
	frame[0] = 0xff
	frame[1] = 0xfb
	frame[2] = 0x90
	frame[3] = 0x00
	return frame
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

const FRAME_SECONDS = 1152 / 44100

test('item 381 (HB-1073 add. 9): a false first MP3 frame is not counted when resync follows', () => {
	const junk = new Uint8Array(10)
	const bytes = concat(mp3Frame(), junk, mp3Frame(), mp3Frame())
	const duration = computeAudioDurationSeconds(bytes)
	assert.ok(duration !== undefined)
	assert.ok(Math.abs(duration - 2 * FRAME_SECONDS) < 1e-9, `expected 2 frames, got ${duration / FRAME_SECONDS}`)
})

test('item 381 control: three confirmed MP3 frames count three', () => {
	const bytes = concat(mp3Frame(), mp3Frame(), mp3Frame())
	const duration = computeAudioDurationSeconds(bytes)
	assert.ok(Math.abs(duration - 3 * FRAME_SECONDS) < 1e-9, `expected 3 frames, got ${duration / FRAME_SECONDS}`)
})

const u32be = (n) => new Uint8Array([(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff])
const box = (type, payload) => {
	const out = new Uint8Array(8 + payload.length)
	out.set(u32be(out.length), 0)
	out.set(new TextEncoder().encode(type), 4)
	out.set(payload, 8)
	return out
}
const mvhdV0 = (timescale, duration) => {
	const payload = new Uint8Array(20)
	payload.set(u32be(timescale), 12)
	payload.set(u32be(duration), 16)
	return box('mvhd', payload)
}
const tkhd = (width, height) => {
	// HB-1073 addendum 10: the standard tkhd layout —
	// width/height sit at payload offsets 76/80 (v0).
	const payload = new Uint8Array(84)
	payload.set(u32be(width * 65536), 76)
	payload.set(u32be(height * 65536), 80)
	return box('tkhd', payload)
}
const hdlr = (handler) => {
	const payload = new Uint8Array(24)
	payload.set(new TextEncoder().encode(handler), 8)
	return box('hdlr', payload)
}

test('item 381 (HB-1073 add. 9): both duration APIs answer the MP4 duration for an MP4 carrying MP3 frames', () => {
	const mp4 = concat(
		box('ftyp', new TextEncoder().encode('isom0000isom')),
		box('free', concat(mp3Frame(), mp3Frame())),
		box('moov', concat(mvhdV0(1000, 5000), box('trak', concat(tkhd(640, 480), box('mdia', hdlr('vide'))))))
	)
	assert.equal(computeAudioDurationSeconds(mp4), 5, 'the audio API must not let free-box MP3 frames shadow the mvhd')
	assert.equal(computeMediaMetadata(mp4).durationSeconds, 5)
})

test('item 381 control: a plain MP3 still answers its frame-walk duration on both APIs', () => {
	const bytes = concat(mp3Frame(), mp3Frame())
	assert.ok(Math.abs(computeAudioDurationSeconds(bytes) - 2 * FRAME_SECONDS) < 1e-9)
	assert.ok(Math.abs(computeMediaMetadata(bytes).durationSeconds - 2 * FRAME_SECONDS) < 1e-9)
})
