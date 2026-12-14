// fix323-media-ogg-intermediate-granule.test.mjs — batch 3.0.23
// item 48 (HB-1041 addendum 5): granule agreement was judged
// only on the last audio page, so an intermediate overshoot or
// undershoot carried monotonically to an exact final granule
// probed as a complete stream. Trials fail without the fix;
// controls pin exact intermediate granules and final-page
// end trimming.

import assert from 'node:assert/strict'
import test from 'node:test'

import { oggOpusDurationSamples, parseOggOpusPackets } from '../dist/esm/services/ogg-opus.js'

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
const streamOf = (granules) => {
	const head = new Uint8Array(19)
	head.set([...'OpusHead'].map((c) => c.charCodeAt(0)), 0)
	head[8] = 1
	head[9] = 1
	head[10] = PRESKIP & 0xff
	head[11] = (PRESKIP >> 8) & 0xff
	new DataView(head.buffer).setUint32(12, 48000, true)
	const tags = new Uint8Array(16)
	tags.set([...'OpusTags'].map((c) => c.charCodeAt(0)), 0)
	const packet = new Uint8Array([(1 << 3) | 0, 1, 2, 3])
	const pages = [oggPage(0x02, 0, 0, head), oggPage(0x00, 0, 1, tags)]
	granules.forEach((granule, i) => {
		pages.push(oggPage(i === granules.length - 1 ? 0x04 : 0x00, granule, 2 + i, packet))
	})
	const out = new Uint8Array(pages.reduce((n, p) => n + p.length, 0))
	let at = 0
	for (const p of pages) {
		out.set(p, at)
		at += p.length
	}
	return out
}
const exact = (count) => Array.from({ length: count }, (_, i) => PRESKIP + 960 * (i + 1))

test('item 48: an intermediate granule overshoot is not a complete stream', () => {
	const granules = exact(6)
	granules[0] = 5312
	const stream = streamOf(granules)
	assert.equal(parseOggOpusPackets(stream).complete, false)
	assert.equal(oggOpusDurationSamples(stream), undefined)
})

test('item 48: an intermediate granule undershoot is not a complete stream', () => {
	const granules = exact(6)
	granules[0] = 400
	const stream = streamOf(granules)
	assert.equal(parseOggOpusPackets(stream).complete, false)
	assert.equal(oggOpusDurationSamples(stream), undefined)
})

test('item 48 controls: exact intermediate granules and final end-trimming still probe', () => {
	assert.equal(parseOggOpusPackets(streamOf(exact(6))).complete, true)
	assert.equal(oggOpusDurationSamples(streamOf(exact(6))), 5760)
	const trimmed = exact(6)
	trimmed[5] = PRESKIP + 5760 - 100
	assert.equal(parseOggOpusPackets(streamOf(trimmed)).complete, true)
	assert.equal(oggOpusDurationSamples(streamOf(trimmed)), 5660)
})
