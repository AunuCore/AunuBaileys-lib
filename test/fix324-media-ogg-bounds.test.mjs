// fix324-media-ogg-bounds.test.mjs — batch 3.0.24 items
// 58, 110, 111, 112, 113, 114 (HB-1041 addenda 7 + 8,
// HB-801 addenda 8 + 9 + 10, HB-1004 addendum 270): the
// Ogg/Opus bounds judged as one cluster — the final
// granule must agree like the intermediate ones, a
// family-1 multistream packet is N self-delimiting
// packets (never regrouped as one code-0 frame), the
// header organization and family-1 limits bind
// completeness, every frame fits the 1275-byte bound,
// and a hostile subarray cannot fabricate the parsed
// bytes. Trials fail without the fixes; controls pin
// the lawful shapes.

import assert from 'node:assert/strict'
import test from 'node:test'

import { copyIntrinsicBytes } from '../dist/esm/kernel/safe-render.js'
import { oggOpusDurationSamples, parseOggOpusPackets, repacketizeOggOpusToCode3 } from '../dist/esm/services/ogg-opus.js'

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

/** One page carrying the given packets whole. */
const oggPage = (headerType, granule, seq, packets) => {
	const segs = []
	const data = []
	for (const packet of packets) {
		let rem = packet.length
		while (rem >= 255) {
			segs.push(255)
			rem -= 255
		}

		segs.push(rem)
		data.push(...packet)
	}

	const page = new Uint8Array(27 + segs.length + data.length)
	page.set([0x4f, 0x67, 0x67, 0x53], 0)
	page[5] = headerType
	const view = new DataView(page.buffer)
	view.setBigUint64(6, BigInt(granule), true)
	view.setUint32(14, 42, true)
	view.setUint32(18, seq >>> 0, true)
	page[26] = segs.length
	page.set(segs, 27)
	page.set(data, 27 + segs.length)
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

/** Head page, tags page, then one audio page per packet. */
const streamOf = (packets, granules, head = opusHead()) => {
	const pages = [oggPage(0x02, 0, 0, [head]), oggPage(0x00, 0, 1, [opusTags()])]
	packets.forEach((packet, i) => {
		pages.push(oggPage(i === packets.length - 1 ? 0x04 : 0x00, granules[i], 2 + i, [packet]))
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

// ---- item 58: final granule agreement -----------------------------------------

test('item 58: a final granule overshoot is not a complete stream', () => {
	const stream = streamOf([CODE0], [PRESKIP + 960 + 500])
	assert.equal(parseOggOpusPackets(stream).complete, false)
	assert.equal(oggOpusDurationSamples(stream), undefined)
})

test('item 58: a final granule undershoot reaching before the last packet is not complete', () => {
	const stream = streamOf([CODE0, CODE0], [PRESKIP + 960, PRESKIP + 960])
	assert.equal(parseOggOpusPackets(stream).complete, false)
	assert.equal(oggOpusDurationSamples(stream), undefined)
})

test('item 58 controls: exact and end-trimmed final granules stay complete', () => {
	assert.equal(parseOggOpusPackets(streamOf([CODE0], [PRESKIP + 960])).complete, true)
	assert.equal(oggOpusDurationSamples(streamOf([CODE0], [PRESKIP + 960])), 960)
	const trimmed = streamOf([CODE0, CODE0], [PRESKIP + 960, PRESKIP + 1920 - 100])
	assert.equal(parseOggOpusPackets(trimmed).complete, true)
	assert.equal(oggOpusDurationSamples(trimmed), 1820)
})

// ---- item 110: multistream family-1 packets ------------------------------------

const multiHead = () => opusHead({ channels: 2, family: 1, streams: 2, coupled: 1, mapping: [0, 1] })
// Two code-0 sub-packets: the first self-delimiting (length 3), the last plain.
const MULTI = new Uint8Array([8, 3, 1, 2, 3, 8, 4, 5, 6])

test('item 110: a multistream packet probes its shared duration and is never regrouped', () => {
	const stream = streamOf([MULTI], [PRESKIP + 960], multiHead())
	assert.equal(parseOggOpusPackets(stream).complete, true)
	assert.equal(oggOpusDurationSamples(stream), 960)
	// HB-801 addendum 12: the untouched path returns a
	// copy — the caller's buffer is never handed back, so
	// a later mutation cannot poison the returned stream.
	// The bytes stay untouched; the identity does not.
	const untouched = repacketizeOggOpusToCode3(stream)
	assert.notEqual(untouched, stream, 'the multistream stream is not the caller buffer')
	assert.deepEqual(untouched, stream, 'the multistream stream bytes are returned untouched')
})

test('item 110: multistream sub-packets that disagree or do not split prove no duration', () => {
	// Second stream claims 60 ms against the first stream's 20 ms.
	const disagree = new Uint8Array([8, 3, 1, 2, 3, toc(3, 0), 4, 5, 6])
	assert.equal(oggOpusDurationSamples(streamOf([disagree], [PRESKIP + 960], multiHead())), undefined)
	// The first sub-packet's length runs past the packet.
	const overrun = new Uint8Array([8, 9, 1, 2, 3, 8, 4, 5, 6])
	assert.equal(oggOpusDurationSamples(streamOf([overrun], [PRESKIP + 960], multiHead())), undefined)
	// A code-3 self-delimiting sub-packet (2 frames) plus a code-1 tail of the same 40 ms.
	const mixed = new Uint8Array([toc(1, 3), 0x80 | 2, 2, 2, 1, 2, 3, 4, toc(1, 1), 5, 6, 7, 8])
	assert.equal(oggOpusDurationSamples(streamOf([mixed], [PRESKIP + 1920], multiHead())), 1920)
})

test('item 110 control: a single-stream family-1 stream still regroups', () => {
	const stream = streamOf([CODE0, CODE0, CODE0], [PRESKIP + 960, PRESKIP + 1920, PRESKIP + 2880], opusHead({ channels: 2, family: 1, streams: 1, coupled: 1, mapping: [0, 1] }))
	const regrouped = repacketizeOggOpusToCode3(stream)
	assert.notEqual(regrouped, stream)
	assert.equal(parseOggOpusPackets(regrouped).complete, true)
	assert.equal(oggOpusDurationSamples(regrouped), 2880)
})

// ---- item 111: header organization ----------------------------------------------

test('item 111: misplaced or absent headers are not complete', () => {
	const head = opusHead()
	const tags = opusTags()
	const join = (pages) => {
		const out = new Uint8Array(pages.reduce((n, p) => n + p.length, 0))
		let at = 0
		for (const p of pages) {
			out.set(p, at)
			at += p.length
		}

		return out
	}

	// OpusHead and OpusTags sharing the first page.
	const headTagsSamePage = join([oggPage(0x02, 0, 0, [head, tags]), oggPage(0x04, PRESKIP + 960, 1, [CODE0])])
	assert.equal(parseOggOpusPackets(headTagsSamePage).complete, false)
	assert.equal(oggOpusDurationSamples(headTagsSamePage), undefined)

	// OpusTags sharing its page with audio.
	const tagsAudioSamePage = join([oggPage(0x02, 0, 0, [head]), oggPage(0x04, PRESKIP + 960, 1, [tags, CODE0])])
	assert.equal(parseOggOpusPackets(tagsAudioSamePage).complete, false)
	assert.equal(oggOpusDurationSamples(tagsAudioSamePage), undefined)

	// A non-Opus first packet.
	const notOpus = streamOf([CODE0], [PRESKIP + 960], new Uint8Array([...'NotOpus!'].map((c) => c.charCodeAt(0)).concat([1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0])))
	assert.equal(parseOggOpusPackets(notOpus).complete, false)
	assert.equal(oggOpusDurationSamples(notOpus), undefined)

	// A second packet that is not OpusTags.
	const noTags = join([oggPage(0x02, 0, 0, [head]), oggPage(0x00, 0, 1, [CODE0]), oggPage(0x04, PRESKIP + 960, 2, [CODE0])])
	assert.equal(parseOggOpusPackets(noTags).complete, false)

	// OpusHead alone: the header organization is unfinished.
	const headOnly = join([oggPage(0x04 | 0x02, 0, 0, [head])])
	assert.equal(parseOggOpusPackets(headOnly).complete, false)

	// Control: the lawful organization stays complete.
	assert.equal(parseOggOpusPackets(streamOf([CODE0], [PRESKIP + 960])).complete, true)
})

// ---- item 112: family-1 bounds ---------------------------------------------------

test('item 112: family-1 headers past the channel bounds are not complete', () => {
	const nineChannels = streamOf([CODE0], [PRESKIP + 960], opusHead({ channels: 9, family: 1, streams: 5, coupled: 4, mapping: [0, 1, 2, 3, 4, 5, 6, 7, 8] }))
	assert.equal(parseOggOpusPackets(nineChannels).complete, false)
	assert.equal(oggOpusDurationSamples(nineChannels), undefined)

	const tooManyDecoded = streamOf([CODE0], [PRESKIP + 960], opusHead({ channels: 2, family: 1, streams: 200, coupled: 100, mapping: [0, 1] }))
	assert.equal(parseOggOpusPackets(tooManyDecoded).complete, false)
	assert.equal(oggOpusDurationSamples(tooManyDecoded), undefined)

	// Control: 8 channels at the bound stay complete.
	const eight = streamOf([CODE0], [PRESKIP + 960], opusHead({ channels: 8, family: 1, streams: 1, coupled: 0, mapping: [0, 255, 255, 255, 255, 255, 255, 255] }))
	assert.equal(parseOggOpusPackets(eight).complete, true)
	assert.equal(oggOpusDurationSamples(eight), 960)
})

// ---- item 113: the 1275-byte frame bound ------------------------------------------

test('item 113: frames past 1275 bytes prove no duration in any code', () => {
	const big = (n) => new Uint8Array(n).fill(7)
	// Code 0: one 2000-byte frame.
	assert.equal(oggOpusDurationSamples(streamOf([new Uint8Array([toc(1, 0), ...big(2000)])], [PRESKIP + 960])), undefined)
	// Code 1: two 1276-byte frames.
	assert.equal(oggOpusDurationSamples(streamOf([new Uint8Array([toc(1, 1), ...big(2552)])], [PRESKIP + 1920])), undefined)
	// Code 2: first frame 1 byte, second frame 1276 bytes.
	assert.equal(oggOpusDurationSamples(streamOf([new Uint8Array([toc(1, 2), 1, 9, ...big(1276)])], [PRESKIP + 1920])), undefined)
	// Code 3 CBR: 2 x 2000-byte frames.
	assert.equal(oggOpusDurationSamples(streamOf([new Uint8Array([toc(1, 3), 2, ...big(4000)])], [PRESKIP + 1920])), undefined)
	// Code 3 VBR: lengths 2 and a 1276-byte last frame.
	assert.equal(oggOpusDurationSamples(streamOf([new Uint8Array([toc(1, 3), 0x80 | 2, 2, 1, 2, ...big(1276)])], [PRESKIP + 1920])), undefined)
})

test('item 113 controls: frames at exactly 1275 bytes still probe', () => {
	const big = (n) => new Uint8Array(n).fill(7)
	assert.equal(oggOpusDurationSamples(streamOf([new Uint8Array([toc(1, 0), ...big(1275)])], [PRESKIP + 960])), 960)
	assert.equal(oggOpusDurationSamples(streamOf([new Uint8Array([toc(1, 3), 2, ...big(2550)])], [PRESKIP + 1920])), 1920)
	// The pages themselves stay well-formed; only the duration is unproven.
	assert.equal(parseOggOpusPackets(streamOf([new Uint8Array([toc(1, 0), ...big(2000)])], [PRESKIP + 960])).complete, true)
})

// ---- item 114: hostile subarray ----------------------------------------------------

test('item 114: a throwing or lying subarray cannot fabricate the parsed stream', () => {
	const stream = streamOf([CODE0], [PRESKIP + 960])
	class ThrowingSubarray extends Uint8Array {
		subarray() {
			throw new Error('no subarray for you')
		}
	}

	class LyingSubarray extends Uint8Array {
		subarray() {
			return new Uint8Array(4)
		}
	}

	for (const Evil of [ThrowingSubarray, LyingSubarray]) {
		const evil = new Evil(stream.length)
		evil.set(stream)
		const parsed = parseOggOpusPackets(evil)
		assert.equal(parsed.packets.length, 3)
		assert.equal(parsed.complete, true)
		assert.equal(oggOpusDurationSamples(evil), 960)
		assert.deepEqual(copyIntrinsicBytes(evil), stream)
	}
})
