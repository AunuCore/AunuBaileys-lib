// fix1271 (HB-801 addendum 13): a single zero-packet page
// (BOS+EOS, 0 segments) walked cleanly and every
// header-organization check was gated on packets existing, so a
// container with no OpusHead at all parsed complete:true.

import assert from 'node:assert/strict'
import test from 'node:test'

import { parseOggOpusPackets } from '../dist/esm/services/ogg-opus.js'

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

test('fix1271: a zero-packet BOS+EOS page is not a complete Opus stream', () => {
	const parsed = parseOggOpusPackets(oggPage({ type: 6, granule: 0, serial: 1, sequence: 0, packets: [] }))
	assert.equal(parsed.packets.length, 0)
	assert.equal(parsed.complete, false)
})

test('fix1271 control: empty input keeps its established verdict; a junk packet stays incomplete', () => {
	assert.equal(parseOggOpusPackets(new Uint8Array(0)).complete, true)
	assert.equal(parseOggOpusPackets(oggPage({ type: 6, granule: 0, serial: 1, sequence: 0, packets: [new TextEncoder().encode('XXXX')] })).complete, false)
})
