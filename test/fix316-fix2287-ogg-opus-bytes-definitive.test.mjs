// fix2287 (HB-801 addendum 14): lawful OGG/Opus bytes
// carrying a definitive refusal field parsed complete,
// proved a duration, and repacketized to code 3. The shared
// parse gate now yields each path's no-data verdict
// (zero packets, undefined duration, untouched copy);
// empty refusal fields stay lawful. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { oggOpusDurationSamples, parseOggOpusPackets, repacketizeOggOpusToCode3 } from '../dist/esm/services/ogg-opus.js'

const CRC_TABLE = (() => {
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
		crc = (((crc << 8) >>> 0) ^ CRC_TABLE[((crc >>> 24) & 0xff) ^ page[i]]) >>> 0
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
const frame = () => new Uint8Array([0xfc, 0xff, 0xfe])
const stream = () =>
	concat(
		oggPage(2, 0, 0, opusHead()),
		oggPage(0, 0, 1, opusTags()),
		oggPage(0, 312 + 960, 2, frame()),
		oggPage(0, 312 + 1920, 3, frame()),
		oggPage(4, 312 + 2880, 4, frame())
	)
const withRefusal = (bytes, refusal) => Object.assign(new Uint8Array(bytes), refusal)

test('fix2287 control: clean and empty-refusal bytes parse, duration, and repacketize', () => {
	for (const refusal of [{}, { error: '', errors: [], acknowledged: true }, { error: 0 }]) {
		const bytes = withRefusal(stream(), refusal)
		const parsed = parseOggOpusPackets(bytes)
		assert.equal(parsed.packets.length, 5)
		assert.equal(parsed.complete, true)
		assert.equal(oggOpusDurationSamples(bytes), 2880)
		assert.equal(parseOggOpusPackets(repacketizeOggOpusToCode3(bytes)).complete, true)
	}
})

test('fix2287: definitive bytes take the no-data verdict on every path', () => {
	for (const refusal of [{ error: 'read failed' }, { acknowledged: false }, { errors: [{ message: 'read failed' }] }]) {
		const bytes = withRefusal(stream(), refusal)
		const parsed = parseOggOpusPackets(bytes)
		assert.equal(parsed.packets.length, 0)
		assert.equal(parsed.complete, false)
		assert.equal(oggOpusDurationSamples(bytes), undefined)
		const untouched = repacketizeOggOpusToCode3(bytes)
		assert.deepEqual([...untouched], [...stream()])
		assert.notEqual(untouched, bytes)
	}
})

test('fix2287 contrast: error-only bytes already yield no packets and no duration', () => {
	const empty = withRefusal(new Uint8Array(0), { error: 'read failed' })
	assert.equal(parseOggOpusPackets(empty).packets.length, 0)
	assert.equal(oggOpusDurationSamples(empty), undefined)
})
