// fix2151 (HB-982 addendum 255): the Ogg/Opus reader
// copied its whole input before the first verdict, and
// repacketize copied it again just to read the 4-byte
// magic. The intrinsic length now caps the reader at the
// metadata class's 64 MiB before any copy, the magic is
// judged from an intrinsic view, and an oversize input
// keeps repacketize's untouched promise. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { oggOpusDurationSamples, parseOggOpusPackets, repacketizeOggOpusToCode3 } from '../dist/esm/services/ogg-opus.js'

const CAP = 64 * 1024 * 1024
const hasCode = (code) => (err) => err && err.code === code

// A minimal complete Ogg/Opus stream (head, tags, one
// 20 ms audio packet past a 312-sample pre-skip).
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
const opusHead = () => {
	const head = new Uint8Array(19)
	head.set([...'OpusHead'].map((c) => c.charCodeAt(0)), 0)
	head[8] = 1
	head[9] = 1
	head[10] = 312 & 0xff
	head[11] = (312 >> 8) & 0xff
	new DataView(head.buffer).setUint32(12, 48000, true)
	return head
}
const opusTags = () => {
	const vendor = new TextEncoder().encode('aunucore-test')
	const tags = new Uint8Array(8 + 4 + vendor.length + 4)
	tags.set([...'OpusTags'].map((c) => c.charCodeAt(0)), 0)
	new DataView(tags.buffer).setUint32(8, vendor.length, true)
	tags.set(vendor, 12)
	return tags
}
const concat = (...parts) => {
	const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
	let at = 0
	for (const part of parts) {
		out.set(part, at)
		at += part.length
	}

	return out
}
const oggStream = concat(
	oggPage(2, 0, 0, opusHead()),
	oggPage(0, 0, 1, opusTags()),
	oggPage(4, 312 + 960, 2, new Uint8Array([0xfc, 0xff, 0xfe]))
)

test('fix2151: an input past the cap refuses invalid-input before the copy, on parse and duration', () => {
	const oversize = new Uint8Array(CAP + 1)
	assert.throws(() => parseOggOpusPackets(oversize), hasCode('media/invalid-input'))
	assert.throws(() => oggOpusDurationSamples(oversize), hasCode('media/invalid-input'))
})

test('fix2151: an oversize input keeps the untouched promise, Ogg-prefixed or not', () => {
	const plain = new Uint8Array(CAP + 1).fill(7)
	const plainOut = repacketizeOggOpusToCode3(plain)
	assert.equal(plainOut.length, plain.length)
	assert.notEqual(plainOut, plain, 'untouched is still a copy, not the caller buffer')
	assert.equal(plainOut[CAP], 7)

	const prefixed = new Uint8Array(CAP + 1)
	prefixed.set([0x4f, 0x67, 0x67, 0x53], 0)
	const prefixedOut = repacketizeOggOpusToCode3(prefixed)
	assert.equal(prefixedOut.length, prefixed.length)
	assert.deepEqual([...prefixedOut.subarray(0, 4)], [0x4f, 0x67, 0x67, 0x53])
})

test('fix2151 control: a small complete stream still parses, durations, and repacketizes', () => {
	const parsed = parseOggOpusPackets(oggStream)
	assert.equal(parsed.complete, true)
	assert.equal(parsed.packets.length, 3)
	assert.equal(oggOpusDurationSamples(oggStream), 960)
	const regrouped = repacketizeOggOpusToCode3(oggStream)
	assert.deepEqual([...regrouped.subarray(0, 4)], [0x4f, 0x67, 0x67, 0x53])
	assert.equal(parseOggOpusPackets(regrouped).complete, true)
})

test('fix2151 control: a non-Ogg small input is returned untouched', () => {
	const input = new Uint8Array([1, 2, 3, 4, 5])
	const out = repacketizeOggOpusToCode3(input)
	assert.deepEqual([...out], [1, 2, 3, 4, 5])
	assert.notEqual(out, input)
})
