// fix321-ogg-opushead-mapping-family.test.mjs — batch 3.0.21
// item 85 (HB-801 addendum 6): parseOggOpusPackets judged an
// OpusHead by length, version and a non-zero channel count
// only — a family-1 header whose mapping table was truncated,
// and a family-0 header naming 8 channels, both read as
// complete streams no decoder can open, and the regrouper
// would re-emit them as valid. Trials fail without the fix.

import assert from 'node:assert/strict'
import test from 'node:test'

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

/** OpusHead with a chosen channel count, mapping family and family-1 table. */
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

const streamWithHead = (head) => {
	const audio = new Uint8Array([8, 1, 2, 3])
	const pages = [oggPage(0x02, 0, 0, head), oggPage(0x00, 0, 1, opusTags()), oggPage(0x04, PRESKIP + 960, 2, audio)]
	const out = new Uint8Array(pages.reduce((n, p) => n + p.length, 0))
	let at = 0
	for (const p of pages) {
		out.set(p, at)
		at += p.length
	}

	return out
}

// ---- controls ----------------------------------------------------------------

test('item 85 controls: well-formed family 0 and family 1 headers stay complete', () => {
	assert.equal(parseOggOpusPackets(streamWithHead(opusHead({ channels: 1, family: 0 }))).complete, true)
	assert.equal(parseOggOpusPackets(streamWithHead(opusHead({ channels: 2, family: 0 }))).complete, true)

	// Family 1 stereo: one coupled stream, mapping table [0, 1].
	const stereo = streamWithHead(opusHead({ channels: 2, family: 1, streams: 1, coupled: 1, mapping: [0, 1] }))
	assert.equal(parseOggOpusPackets(stereo).complete, true)
	assert.equal(oggOpusDurationSamples(stereo), 960)

	// Family 1 with a silent (255) mapped channel is recorded shape.
	const silent = streamWithHead(opusHead({ channels: 2, family: 1, streams: 1, coupled: 0, mapping: [0, 255] }))
	assert.equal(parseOggOpusPackets(silent).complete, true)
})

// ---- trials ------------------------------------------------------------------

test('item 85: a truncated family-1 mapping table is not a complete stream', () => {
	// The ledger probe: family 1, 2 channels, 19 bytes — the table is absent.
	const truncated = streamWithHead(opusHead({ channels: 2, family: 1, streams: 1, coupled: 1, mapping: [] }).subarray(0, 19))
	assert.equal(parseOggOpusPackets(truncated).complete, false)
	assert.equal(oggOpusDurationSamples(truncated), undefined)
	// HB-801 addendum 12: untouched paths return a copy.
	assert.deepEqual(repacketizeOggOpusToCode3(truncated), truncated, 'the regrouper leaves the illegal header untouched')
	assert.notEqual(repacketizeOggOpusToCode3(truncated), truncated)

	// One mapping byte short for 2 channels.
	const short = streamWithHead(opusHead({ channels: 2, family: 1, streams: 1, coupled: 1, mapping: [0] }))
	assert.equal(parseOggOpusPackets(short).complete, false)
})

test('item 85: family 0 names at most 2 channels; other families are not complete', () => {
	assert.equal(parseOggOpusPackets(streamWithHead(opusHead({ channels: 8, family: 0 }))).complete, false)
	assert.equal(parseOggOpusPackets(streamWithHead(opusHead({ channels: 3, family: 0 }))).complete, false)
	assert.equal(parseOggOpusPackets(streamWithHead(opusHead({ channels: 2, family: 2 }))).complete, false)
	assert.equal(parseOggOpusPackets(streamWithHead(opusHead({ channels: 1, family: 255 }))).complete, false)
})

test('item 85: family-1 stream counts must be coherent', () => {
	// No streams at all: nothing to decode.
	assert.equal(parseOggOpusPackets(streamWithHead(opusHead({ channels: 1, family: 1, streams: 0, coupled: 0, mapping: [0] }))).complete, false)

	// More coupled streams than streams.
	assert.equal(parseOggOpusPackets(streamWithHead(opusHead({ channels: 2, family: 1, streams: 1, coupled: 2, mapping: [0, 1] }))).complete, false)

	// A mapping entry naming a decoded channel that does not exist.
	assert.equal(parseOggOpusPackets(streamWithHead(opusHead({ channels: 2, family: 1, streams: 1, coupled: 0, mapping: [0, 5] }))).complete, false)
})
