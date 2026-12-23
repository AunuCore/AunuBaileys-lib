// fix311-1796 — HB-609 addendum 154: an EXIF TIFF whose
// first 0x5741 entry parsed as a record with no recorded
// keys ({"x":1}) shadowed a second entry carrying the pack
// metadata. A record only wins when it carries a usable
// recorded key. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { readStickerExifFromWebP, writeStickerExifToWebP } from '../dist/esm/services/sticker-exif.js'

const chunkBytes = (fourCC, data) => {
	const out = new Uint8Array(8 + data.length + (data.length % 2))
	for (let i = 0; i < 4; i++) {
		out[i] = fourCC.charCodeAt(i)
	}

	new DataView(out.buffer).setUint32(4, data.length, true)
	out.set(data, 8)
	return out
}

const riffWrap = (chunks) => {
	let bodyLength = 0
	for (const chunk of chunks) {
		bodyLength += chunk.length
	}

	const out = new Uint8Array(12 + bodyLength)
	out.set([0x52, 0x49, 0x46, 0x46], 0)
	new DataView(out.buffer).setUint32(4, 4 + bodyLength, true)
	out.set([0x57, 0x45, 0x42, 0x50], 8)
	let cursor = 12
	for (const chunk of chunks) {
		out.set(chunk, cursor)
		cursor += chunk.length
	}

	return out
}

const vp8lWebP = (width, height) => {
	const bits = (width - 1) | ((height - 1) << 14)
	const data = new Uint8Array(6)
	data[0] = 0x2f
	new DataView(data.buffer).setUint32(1, bits, true)
	return riffWrap([chunkBytes('VP8L', data)])
}

const readChunks = (webp) => {
	const chunks = []
	let offset = 12
	while (offset + 8 <= webp.length) {
		const fourCC = String.fromCharCode(webp[offset], webp[offset + 1], webp[offset + 2], webp[offset + 3])
		const size = new DataView(webp.buffer, webp.byteOffset).getUint32(offset + 4, true)
		chunks.push({ fourCC, data: webp.subarray(offset + 8, offset + 8 + size) })
		offset += 8 + size + (size % 2)
	}

	return chunks
}

/** TIFF with one 0x5741 entry per JSON document, in order. */
const tiffWithDocuments = (documents) => {
	const payloads = documents.map((doc) => new TextEncoder().encode(JSON.stringify(doc)))
	const headerLength = 8 + 2 + documents.length * 12 + 4
	let total = headerLength
	for (const payload of payloads) {
		total += payload.length
	}

	const exif = new Uint8Array(total)
	const view = new DataView(exif.buffer)
	exif[0] = 0x49
	exif[1] = 0x49
	view.setUint16(2, 0x2a, true)
	view.setUint32(4, 8, true)
	view.setUint16(8, documents.length, true)
	let valueOffset = headerLength
	payloads.forEach((payload, index) => {
		const entry = 10 + index * 12
		view.setUint16(entry, 0x5741, true)
		view.setUint16(entry + 2, 7, true)
		view.setUint32(entry + 4, payload.length, true)
		view.setUint32(entry + 8, valueOffset, true)
		exif.set(payload, valueOffset)
		valueOffset += payload.length
	})
	return exif
}

const webpWithDocuments = (documents) => {
	// A coherent container from the writer, with the EXIF
	// chunk data swapped for the multi-entry TIFF.
	const written = writeStickerExifToWebP(vp8lWebP(64, 64), { packName: 'Halo' })
	const chunks = readChunks(written).map((chunk) =>
		chunkBytes(chunk.fourCC, chunk.fourCC === 'EXIF' ? tiffWithDocuments(documents) : chunk.data)
	)
	return riffWrap(chunks)
}

test('fix1796: keyless first record does not shadow the valid second entry', () => {
	const webp = webpWithDocuments([{ x: 1 }, { 'sticker-pack-name': 'Halo' }])
	assert.equal(readStickerExifFromWebP(webp)?.packName, 'Halo')
})

test('fix1796: recorded keys in unusable shapes do not shadow either', () => {
	const webp = webpWithDocuments([{ 'sticker-pack-name': 42, emojis: 'nope' }, { 'sticker-pack-name': 'Halo' }])
	assert.equal(readStickerExifFromWebP(webp)?.packName, 'Halo')
})

test('fix1796 control: valid first entry still wins', () => {
	const webp = webpWithDocuments([{ 'sticker-pack-name': 'Halo' }, { 'sticker-pack-name': 'Lain' }])
	assert.equal(readStickerExifFromWebP(webp)?.packName, 'Halo')
})
