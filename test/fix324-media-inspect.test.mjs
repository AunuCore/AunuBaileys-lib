// fix324-media-inspect.test.mjs — batch 3.0.24 items
// 104, 107, 115, 116 (HB-1037 addendum 8, HB-982
// addendum 117, HB-984 addenda 7 + 8): EXIF metadata
// stands on container coherence, the descent probe
// shares one examined budget per inspection and knows
// the walk's visited set, and a complete nested media
// half outranks an incomplete main candidate. Trials
// fail without the fixes; controls pin the lawful
// shapes.

import assert from 'node:assert/strict'
import test from 'node:test'

import { getMediaType, inspectMediaDownload } from '../dist/esm/services/media-inspect.js'
import { readStickerExifFromWebP, readWebpExifData } from '../dist/esm/services/sticker-exif.js'

const KEY = new Uint8Array(32).fill(7)
const SHA = new Uint8Array(32).fill(5)
const URL = 'https://mmg.whatsapp.net/x'
const completeMedia = () => ({ mediaKey: KEY, url: URL, fileSha256: SHA })
const incompleteImage = () => ({ imageMessage: { mediaKey: KEY } })

// ---- item 116: nested complete half outranks incomplete main ----------------------

test('item 116: a complete stickerAudio half outranks an incomplete main candidate', () => {
	const message = { imageMessage: { mediaKey: KEY }, stickerAudio: { sticker: completeMedia(), audio: { mediaKey: KEY } } }
	const result = inspectMediaDownload(message)
	assert.equal(result.status, 'ready')
	assert.equal(result.mediaType, 'sticker')
	assert.equal(getMediaType(message), 'sticker')
})

test('item 116: a complete product image outranks an incomplete main candidate', () => {
	const message = { imageMessage: { mediaKey: KEY }, product: { image: completeMedia() } }
	const result = inspectMediaDownload(message)
	assert.equal(result.status, 'ready')
	assert.equal(result.mediaType, 'product')
})

test('item 116 controls: complete main still wins; incomplete-only keeps its verdict', () => {
	const both = { videoMessage: completeMedia(), stickerAudio: { sticker: completeMedia() } }
	assert.equal(inspectMediaDownload(both).mediaType, 'video')
	const incompleteOnly = { imageMessage: { mediaKey: KEY }, stickerAudio: { sticker: { mediaKey: KEY } } }
	const result = inspectMediaDownload(incompleteOnly)
	assert.equal(result.status, 'unavailable')
	assert.equal(result.reason, 'missing-media-location')
	assert.equal(result.mediaType, 'image')
})

// ---- item 115: descent probe knows the visited walk ---------------------------------

test('item 115: a cycle branch no longer outranks a directly complete branch', () => {
	const completeVideo = () => ({ videoMessage: completeMedia() })
	const B = {}
	const A = { ephemeralMessage: { message: B }, viewOnceMessage: { message: completeVideo() } }
	const R = { ephemeralMessage: { message: A }, viewOnceMessage: { message: completeVideo() } }
	B.content = R
	const result = inspectMediaDownload(R)
	assert.equal(result.status, 'ready')
	assert.equal(result.mediaType, 'video')
	assert.equal(getMediaType(R), 'video')
})

test('item 115 control: a genuine cycle still earns the cycle verdict', () => {
	const A = {}
	const B = { content: A }
	A.content = B
	const result = inspectMediaDownload(A)
	assert.equal(result.status, 'unavailable')
	assert.equal(result.reason, 'wrapper-cycle')
})

// ---- item 107: shared descent examined budget -----------------------------------------

test('item 107: descent probes share one examined budget per inspection', () => {
	let reads = 0
	const build = (depth) => {
		if (depth === 0) {
			return incompleteImage()
		}

		const node = {
			ephemeralMessage: { message: build(depth - 1) },
			viewOnceMessage: { message: build(depth - 1) }
		}
		Object.defineProperty(node, 'imageMessage', {
			enumerable: true,
			get() {
				reads += 1
				return undefined
			}
		})
		return node
	}

	const result = inspectMediaDownload(build(10))
	assert.equal(result.status, 'unavailable')
	assert.equal(result.reason, 'missing-media-location')
	assert.ok(reads <= 9000, `descent probes examined ${reads} nodes, past the shared budget`)
})

// ---- item 104: EXIF coherence -----------------------------------------------------------

const chunk = (cc, data) => {
	const out = new Uint8Array(8 + data.length + (data.length % 2))
	for (let i = 0; i < 4; i++) {
		out[i] = cc.charCodeAt(i)
	}

	new DataView(out.buffer).setUint32(4, data.length, true)
	out.set(data, 8)
	return out
}
const riff = (chunks) => {
	const body = chunks.reduce((n, c) => n + c.length, 0)
	const out = new Uint8Array(12 + body)
	out.set([0x52, 0x49, 0x46, 0x46])
	new DataView(out.buffer).setUint32(4, 4 + body, true)
	out.set([0x57, 0x45, 0x42, 0x50], 8)
	let at = 12
	for (const c of chunks) {
		out.set(c, at)
		at += c.length
	}

	return out
}
const vp8x = (flags) => {
	const data = new Uint8Array(10)
	data[0] = flags
	data[4] = 9
	data[7] = 11
	return chunk('VP8X', data)
}
// Batch 3.0.25 amendment (item 210): one image-data
// byte past the VP8L header.
const vp8l = () => {
	const data = new Uint8Array(6)
	data[0] = 0x2f
	new DataView(data.buffer).setUint32(1, 9 | (11 << 14), true)
	return chunk('VP8L', data)
}
const exifChunk = () => {
	const json = new TextEncoder().encode('{"sticker-pack-name":"Pack"}')
	const ifdSize = 2 + 12 + 4
	const head = new Uint8Array(8 + ifdSize)
	head[0] = 0x49
	head[1] = 0x49
	head[2] = 0x2a
	const view = new DataView(head.buffer)
	view.setUint32(4, 8, true)
	view.setUint16(8, 1, true)
	view.setUint16(10, 0x5741, true)
	view.setUint16(12, 7, true)
	view.setUint32(14, json.length, true)
	view.setUint32(18, 8 + ifdSize, true)
	const payload = new Uint8Array(head.length + json.length)
	payload.set(head, 0)
	payload.set(json, head.length)
	return chunk('EXIF', payload)
}

test('item 104: EXIF metadata surfaces only from a coherent container', () => {
	const coherent = riff([vp8x(0x08), vp8l(), exifChunk()])
	assert.equal(readStickerExifFromWebP(coherent)?.packName, 'Pack')
	assert.ok(readWebpExifData(coherent) !== undefined)

	// Simple format carrying EXIF: no VP8X at all.
	const simple = riff([vp8l(), exifChunk()])
	assert.equal(readStickerExifFromWebP(simple), undefined)
	assert.equal(readWebpExifData(simple), undefined)

	// VP8X present but its EXIF flag denies the chunk.
	const flagOff = riff([vp8x(0), vp8l(), exifChunk()])
	assert.equal(readStickerExifFromWebP(flagOff), undefined)
	assert.equal(readWebpExifData(flagOff), undefined)

	// VP8X not in first position.
	const misplaced = riff([vp8l(), vp8x(0x08), exifChunk()])
	assert.equal(readStickerExifFromWebP(misplaced), undefined)
})
