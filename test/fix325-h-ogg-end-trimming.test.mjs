// fix325-h-ogg-end-trimming.test.mjs — batch 3.0.25
// item 79 (HB-801 addendum 11): repacketize stamped
// the final page with the raw cumulative TOC total,
// expanding an end-trimmed stream's duration to the
// full frame count. The final granule now keeps the
// stream's own end-trimming. Trials fail without
// the fix; controls pin untrimmed streams.

import assert from 'node:assert/strict'
import test from 'node:test'

import { oggOpusDurationSamples, parseOggOpusPackets, repacketizeOggOpusToCode3 } from '../dist/esm/services/ogg-opus.js'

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

const opusHead = () => {
	const head = new Uint8Array(19)
	head.set([...'OpusHead'].map((c) => c.charCodeAt(0)), 0)
	head[8] = 1
	head[9] = 1
	head[10] = PRESKIP & 0xff
	head[11] = (PRESKIP >> 8) & 0xff
	new DataView(head.buffer).setUint32(12, 48000, true)
	head[18] = 0
	return head
}

const opusTags = () => {
	const tags = new Uint8Array(16)
	tags.set([...'OpusTags'].map((c) => c.charCodeAt(0)), 0)
	return tags
}

const streamOf = (packets, granules) => {
	const pages = [oggPage(0x02, 0, 0, [opusHead()]), oggPage(0x00, 0, 1, [opusTags()])]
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

const CODE0 = new Uint8Array([(1 << 3) | 0, 1, 2, 3]) // config 1 (20 ms), code 0

test('item 79: repacketizing keeps the end-trimming of the final granule', () => {
	const trimmed = streamOf(
		[CODE0, CODE0, CODE0, CODE0, CODE0],
		[PRESKIP + 960, PRESKIP + 1920, PRESKIP + 2880, PRESKIP + 3840, PRESKIP + 4800 - 300]
	)
	assert.equal(oggOpusDurationSamples(trimmed), 4500)
	const repacked = repacketizeOggOpusToCode3(trimmed)
	assert.equal(parseOggOpusPackets(repacked).complete, true)
	assert.equal(oggOpusDurationSamples(repacked), 4500)
})

test('item 79 control: an untrimmed stream keeps its full duration', () => {
	const full = streamOf(
		[CODE0, CODE0, CODE0, CODE0, CODE0],
		[PRESKIP + 960, PRESKIP + 1920, PRESKIP + 2880, PRESKIP + 3840, PRESKIP + 4800]
	)
	const repacked = repacketizeOggOpusToCode3(full)
	assert.equal(oggOpusDurationSamples(repacked), 4800)
})
