// fix321-ogg-duration-frame-structure.test.mjs — batch 3.0.21
// item 14 (HB-1041 addendum 3): oggOpusDurationSamples trusted
// TOC frame counts without validating the Opus packet frame
// structure (code 1/2/3) or the granule agreement, so a
// 2-byte code-3 stub claiming 48 frames probed as 0,96 s and
// forged TOC counts stamped false durations through the
// sound-sticker probe. Trials fail without the fix; controls
// pin well-formed packets of every code.

import assert from 'node:assert/strict'
import test from 'node:test'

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

const opusHead = () => {
	const head = new Uint8Array(19)
	head.set([...'OpusHead'].map((c) => c.charCodeAt(0)), 0)
	head[8] = 1
	head[9] = 1
	head[10] = PRESKIP & 0xff
	head[11] = (PRESKIP >> 8) & 0xff
	new DataView(head.buffer).setUint32(12, 48000, true)
	return head
}

const opusTags = () => {
	const tags = new Uint8Array(16)
	tags.set([...'OpusTags'].map((c) => c.charCodeAt(0)), 0)
	return tags
}

/** One audio page per packet; granules default to preSkip + cumulative TOC samples. */
const streamOf = (packets, granules) => {
	const pages = [oggPage(0x02, 0, 0, opusHead()), oggPage(0x00, 0, 1, opusTags())]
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

// TOC helpers: config 1 = 20 ms = 960 samples; config 19 = 20 ms; config 3 = 60 ms.
const toc = (config, code) => ((config << 3) | code) & 0xff
const CODE0 = new Uint8Array([toc(1, 0), 1, 2, 3])

// ---- controls: well-formed packets of every code -----------------------------

test('item 14 controls: well-formed code 0/1/2/3 packets probe their TOC duration', () => {
	assert.equal(oggOpusDurationSamples(streamOf([CODE0], [PRESKIP + 960])), 960)

	// Code 1: two equal frames, 4 payload bytes.
	const code1 = new Uint8Array([toc(1, 1), 1, 2, 3, 4])
	assert.equal(oggOpusDurationSamples(streamOf([code1], [PRESKIP + 1920])), 1920)

	// Code 2: first frame length 2, then 2 + 3 frame bytes.
	const code2 = new Uint8Array([toc(1, 2), 2, 1, 2, 3, 4, 5])
	assert.equal(oggOpusDurationSamples(streamOf([code2], [PRESKIP + 1920])), 1920)

	// Code 2 two-byte length: first frame 252 bytes (252, 0), second frame 1 byte.
	const code2Wide = new Uint8Array([toc(1, 2), 252, 0, ...new Uint8Array(252).fill(7), 9])
	assert.equal(oggOpusDurationSamples(streamOf([code2Wide], [PRESKIP + 1920])), 1920)

	// Code 3 VBR: 3 frames, lengths 2 and 2, last frame 2 bytes.
	const code3Vbr = new Uint8Array([toc(1, 3), 0x80 | 3, 2, 2, 1, 2, 3, 4, 5, 6])
	assert.equal(oggOpusDurationSamples(streamOf([code3Vbr], [PRESKIP + 2880])), 2880)

	// Code 3 CBR: 3 frames sharing 6 bytes evenly.
	const code3Cbr = new Uint8Array([toc(1, 3), 3, 1, 2, 3, 4, 5, 6])
	assert.equal(oggOpusDurationSamples(streamOf([code3Cbr], [PRESKIP + 2880])), 2880)

	// Code 3 with padding: padding length 2, 6 frame bytes, 2 padding bytes.
	const code3Pad = new Uint8Array([toc(1, 3), 0x40 | 3, 2, 1, 2, 3, 4, 5, 6, 0, 0])
	assert.equal(oggOpusDurationSamples(streamOf([code3Pad], [PRESKIP + 2880])), 2880)

	// A code-3 packet at the 120 ms packet bound (6 x 20 ms) is legal.
	const code3Max = new Uint8Array([toc(1, 3), 6, ...new Uint8Array(12).fill(3)])
	assert.equal(oggOpusDurationSamples(streamOf([code3Max], [PRESKIP + 5760])), 5760)
})

// ---- trials: forged frame structure ------------------------------------------

test('item 14: a code-3 stub claiming 48 frames with no frame data probes nothing', () => {
	// The ledger probe: TOC config 19 + frame count 48, zero frame bytes.
	const stub = new Uint8Array([toc(19, 3), 48])
	const stream = streamOf([stub], [PRESKIP + 48 * 960])
	assert.equal(parseOggOpusPackets(stream).complete, true, 'the pages themselves are well-formed')
	assert.equal(oggOpusDurationSamples(stream), undefined)

	// The VBR spelling of the same stub: no length bytes at all.
	const stubVbr = new Uint8Array([toc(19, 3), 0x80 | 48])
	assert.equal(oggOpusDurationSamples(streamOf([stubVbr], [PRESKIP + 48 * 960])), undefined)

	// Repeated stubs must not add up to a duration either.
	const stubs = [stub, stub, stub]
	assert.equal(oggOpusDurationSamples(streamOf(stubs, [PRESKIP + 46080, PRESKIP + 92160, PRESKIP + 138240])), undefined)
})

test('item 14: code-3 length bytes must exist, fit, and leave no zero-length frame', () => {
	// VBR lengths claim more than the packet holds.
	const overrun = new Uint8Array([toc(1, 3), 0x80 | 3, 100, 2, 1, 2, 3, 4])
	assert.equal(oggOpusDurationSamples(streamOf([overrun], [PRESKIP + 2880])), undefined)

	// VBR lengths present but the last frame would be empty.
	const emptyLast = new Uint8Array([toc(1, 3), 0x80 | 3, 2, 2, 1, 2, 3, 4])
	assert.equal(oggOpusDurationSamples(streamOf([emptyLast], [PRESKIP + 2880])), undefined)

	// A zero-length VBR frame.
	const zeroFrame = new Uint8Array([toc(1, 3), 0x80 | 3, 0, 2, 1, 2, 3, 4])
	assert.equal(oggOpusDurationSamples(streamOf([zeroFrame], [PRESKIP + 2880])), undefined)

	// Two-byte VBR length truncated after its first byte.
	const cutLength = new Uint8Array([toc(1, 3), 0x80 | 2, 252])
	assert.equal(oggOpusDurationSamples(streamOf([cutLength], [PRESKIP + 1920])), undefined)

	// CBR bytes that do not divide evenly over the frame count.
	const uneven = new Uint8Array([toc(1, 3), 3, 1, 2, 3, 4, 5])
	assert.equal(oggOpusDurationSamples(streamOf([uneven], [PRESKIP + 2880])), undefined)

	// CBR with fewer bytes than frames (a frame would be empty).
	const starved = new Uint8Array([toc(1, 3), 4, 1, 2])
	assert.equal(oggOpusDurationSamples(streamOf([starved], [PRESKIP + 3840])), undefined)

	// Padding length running past the packet.
	const padOverrun = new Uint8Array([toc(1, 3), 0x40 | 3, 100, 1, 2, 3, 4, 5, 6])
	assert.equal(oggOpusDurationSamples(streamOf([padOverrun], [PRESKIP + 2880])), undefined)

	// A packet longer than the 120 ms Opus packet bound (3 x 60 ms),
	// however evenly its bytes divide.
	const tooLong = new Uint8Array([toc(3, 3), 3, 1, 2, 3, 4, 5, 6])
	assert.equal(oggOpusDurationSamples(streamOf([tooLong], [PRESKIP + 8640])), undefined)
})

test('item 14: code 1 and code 2 packets must carry their frame structure', () => {
	// Code 1 with no payload at all used to count two frames.
	assert.equal(oggOpusDurationSamples(streamOf([new Uint8Array([toc(1, 1)])], [PRESKIP + 1920])), undefined)

	// Code 1 frames are equal-sized: an odd payload cannot split.
	assert.equal(oggOpusDurationSamples(streamOf([new Uint8Array([toc(1, 1), 1, 2, 3])], [PRESKIP + 1920])), undefined)

	// Code 2 with no length byte used to count two frames.
	assert.equal(oggOpusDurationSamples(streamOf([new Uint8Array([toc(1, 2)])], [PRESKIP + 1920])), undefined)

	// Code 2 two-byte length truncated.
	assert.equal(oggOpusDurationSamples(streamOf([new Uint8Array([toc(1, 2), 252])], [PRESKIP + 1920])), undefined)

	// Code 2 first frame longer than the packet.
	assert.equal(oggOpusDurationSamples(streamOf([new Uint8Array([toc(1, 2), 100, 1, 2])], [PRESKIP + 1920])), undefined)

	// Code 2 zero-length first frame / empty second frame.
	assert.equal(oggOpusDurationSamples(streamOf([new Uint8Array([toc(1, 2), 0, 1, 2])], [PRESKIP + 1920])), undefined)
	assert.equal(oggOpusDurationSamples(streamOf([new Uint8Array([toc(1, 2), 2, 1, 2])], [PRESKIP + 1920])), undefined)
})

// ---- trials: granule agreement -----------------------------------------------

test('item 14: the granule must agree with preSkip + TOC samples', () => {
	// The ledger facet: the granule advances 1 sample for a
	// 960-sample packet. The probed duration is the
	// granule's playable sample count (1), never the TOC
	// claim (960) the granule contradicts.
	assert.equal(oggOpusDurationSamples(streamOf([CODE0], [PRESKIP + 1])), 1)

	// A granule far past the TOC total.
	assert.equal(oggOpusDurationSamples(streamOf([CODE0], [PRESKIP + 999999])), undefined)

	// Batch 3.0.23 item 48: an intermediate granule off its
	// cumulative position marks the stream corrupt — the
	// duration probe refuses it instead of trusting the
	// final granule alone.
	const three = [CODE0, CODE0, CODE0]
	assert.equal(oggOpusDurationSamples(streamOf(three, [PRESKIP + 960, PRESKIP + 1500, PRESKIP + 2880])), undefined)

	// Control: exact agreement across pages.
	assert.equal(oggOpusDurationSamples(streamOf(three, [PRESKIP + 960, PRESKIP + 1920, PRESKIP + 2880])), 2880)

	// Control: end trimming — the final granule may fall short of the
	// TOC total inside the last packet; the probed duration is the
	// granule's playable samples.
	assert.equal(oggOpusDurationSamples(streamOf([CODE0, CODE0], [PRESKIP + 960, PRESKIP + 1688])), 1688)

	// Trimming away the whole last packet is not agreement.
	assert.equal(oggOpusDurationSamples(streamOf([CODE0, CODE0], [PRESKIP + 960, PRESKIP + 960])), undefined)
})
