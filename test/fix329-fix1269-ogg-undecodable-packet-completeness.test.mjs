// fix1269 (HB-1041 addendum 10): an undecodable audio packet
// (TOC-only) set audioStructureOk=false, which gated OFF the
// granule judgement — so the junk packet skipped every granule
// check and the stream still parsed complete:true, while the
// same granule beside a decodable packet felled the verdict.

import assert from 'node:assert/strict'
import test from 'node:test'

import { oggOpusDurationSamples, parseOggOpusPackets } from '../dist/esm/services/ogg-opus.js'

const CRC_TABLE = (() => {
	const table = new Uint32Array(256)
	for (let i = 0; i < 256; i++) {
		let r = i << 24
		for (let j = 0; j < 8; j++) r = (r & 0x80000000) !== 0 ? ((r << 1) ^ 0x04c11db7) >>> 0 : (r << 1) >>> 0
		table[i] = r >>> 0
	}
	return table
})()
const oggCrc = (bytes) => {
	let crc = 0
	for (const b of bytes) crc = ((crc << 8) ^ CRC_TABLE[((crc >>> 24) ^ b) & 0xff]) >>> 0
	return crc >>> 0
}
const oggPage = ({ type, granule, serial, sequence, packets }) => {
	const segments = []
	const body = []
	for (const packet of packets) {
		let remaining = packet.length
		while (remaining >= 255) { segments.push(255); remaining -= 255 }
		segments.push(remaining)
		body.push(...packet)
	}
	const header = new Uint8Array(27 + segments.length)
	header.set([0x4f, 0x67, 0x67, 0x53, 0, type], 0)
	const view = new DataView(header.buffer)
	view.setBigUint64(6, BigInt(granule), true)
	view.setUint32(14, serial, true)
	view.setUint32(18, sequence, true)
	header[26] = segments.length
	header.set(segments, 27)
	const page = new Uint8Array(header.length + body.length)
	page.set(header, 0)
	page.set(body, header.length)
	new DataView(page.buffer).setUint32(22, oggCrc(page), true)
	return page
}
const concat = (...arrays) => {
	const total = arrays.reduce((n, a) => n + a.length, 0)
	const joined = new Uint8Array(total)
	let offset = 0
	for (const a of arrays) { joined.set(a, offset); offset += a.length }
	return joined
}
const opusHead = (() => {
	const head = new Uint8Array(19)
	head.set(new TextEncoder().encode('OpusHead'), 0)
	head[8] = 1
	head[9] = 1
	new DataView(head.buffer).setUint16(10, 312, true)
	new DataView(head.buffer).setUint32(12, 48000, true)
	return head
})()
const opusTags = (() => {
	const vendor = new TextEncoder().encode('probe')
	const tags = new Uint8Array(8 + 4 + vendor.length + 4)
	tags.set(new TextEncoder().encode('OpusTags'), 0)
	new DataView(tags.buffer).setUint32(8, vendor.length, true)
	tags.set(vendor, 12)
	return tags
})()
const audioValid = new Uint8Array([0x98, 0x11, 0x22, 0x33])
const audioTocOnly = new Uint8Array([0x98])
const oggStream = (audioPacket, audioGranule) => concat(
	oggPage({ type: 2, granule: 0, serial: 1, sequence: 0, packets: [opusHead] }),
	oggPage({ type: 0, granule: 0, serial: 1, sequence: 1, packets: [opusTags] }),
	oggPage({ type: 4, granule: audioGranule, serial: 1, sequence: 2, packets: [audioPacket] })
)

test('fix1269: an undecodable packet fells complete even with a correct granule', () => {
	assert.equal(parseOggOpusPackets(oggStream(audioTocOnly, 312 + 960)).complete, false)
	assert.equal(oggOpusDurationSamples(oggStream(audioTocOnly, 312 + 960)), undefined)
})

test('fix1269: an undecodable packet with an overshoot granule fells complete', () => {
	assert.equal(parseOggOpusPackets(oggStream(audioTocOnly, 312 + 999999)).complete, false)
})

test('fix1269 control: a decodable packet with a correct granule stays complete', () => {
	assert.equal(parseOggOpusPackets(oggStream(audioValid, 312 + 960)).complete, true)
	assert.equal(parseOggOpusPackets(oggStream(audioValid, 312 + 999999)).complete, false)
})
