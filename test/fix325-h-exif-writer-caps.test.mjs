// fix325-h-exif-writer-caps.test.mjs — batch 3.0.25
// items 114, 139 (HB-982 addendum 132, HB-676
// addendum 124): the EXIF writer minted documents its
// own reader refused (no document cap on
// buildExifChunkData/writeWebpExif), and the emojis
// walk judged neither its pinned length nor its
// examined count — a lying iterator wrote a document
// from a list whose tail was never judged. Trials
// fail without the fixes; controls pin honest packs.

import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import {
	buildExifChunkData,
	buildStickerExifPayload,
	readStickerExifFromWebP,
	writeWebpExif
} from '../dist/esm/services/sticker-exif.js'

const u32le = (n) => new Uint8Array([n & 0xff, (n >> 8) & 0xff, (n >> 16) & 0xff, (n >> 24) & 0xff])

const chunk = (fourcc, payload) => {
	const head = new Uint8Array(8)
	head.set(new TextEncoder().encode(fourcc), 0)
	head.set(u32le(payload.length), 4)
	const pad = payload.length % 2 === 1 ? new Uint8Array([0]) : new Uint8Array(0)
	const out = new Uint8Array(head.length + payload.length + pad.length)
	out.set(head, 0)
	out.set(payload, head.length)
	out.set(pad, head.length + payload.length)
	return out
}

const riff = (...chunks) => {
	const body = chunks.reduce((sum, c) => sum + c.length, 0)
	const out = new Uint8Array(12 + body)
	out.set(new TextEncoder().encode('RIFF'), 0)
	out.set(u32le(4 + body), 4)
	out.set(new TextEncoder().encode('WEBP'), 8)
	let offset = 12
	for (const c of chunks) {
		out.set(c, offset)
		offset += c.length
	}

	return out
}

const vp8lWebp = () => {
	const bits = 511 | (511 << 14)
	const payload = new Uint8Array(6)
	payload[0] = 0x2f
	payload[1] = bits & 0xff
	payload[2] = (bits >> 8) & 0xff
	payload[3] = (bits >> 16) & 0xff
	payload[4] = (bits >> 24) & 0xff
	return riff(chunk('VP8L', payload))
}

const exifInvalid = (err) => err instanceof KernelError && err.code === 'service/invalid-request'

// ---- item 114: writer document caps -----------------------------------------------------------------

test('item 114: buildExifChunkData refuses a document past the reader cap', () => {
	const hugePack = 'p'.repeat(1_100_000)
	assert.throws(
		() => buildExifChunkData({ id: 'pack-1', pack: hugePack, publisher: 'Pub', emojis: [] }),
		exifInvalid
	)
})

test('item 114: writeWebpExif refuses EXIF bytes past the reader cap', () => {
	const oversize = new Uint8Array(1_100_000).fill(0x41)
	assert.throws(() => writeWebpExif(vp8lWebp(), oversize), exifInvalid)
})

test('item 114 control: an honest document still writes and reads back', () => {
	const exif = buildStickerExifPayload({ packId: 'pack-1', packName: 'Pack', packPublisher: 'Pub', emojis: ['😀'] })
	const written = writeWebpExif(vp8lWebp(), exif)
	const read = readStickerExifFromWebP(written)
	assert.equal(read?.packId, 'pack-1')
	assert.equal(read?.packName, 'Pack')
})

// ---- item 139: emojis walk pin and accounting --------------------------------------------------------

const lyingEmojis = (claimedLength, yielded) => {
	const backing = ['😀', '😀']
	return new Proxy(backing, {
		get(target, prop, receiver) {
			if (prop === 'length') {
				return claimedLength
			}

			if (prop === Symbol.iterator) {
				return function* () {
					for (let i = 0; i < yielded; i++) {
						yield '😀'
					}
				}
			}

			return Reflect.get(target, prop, receiver)
		}
	})
}

test('item 139: an emojis iterator yielding fewer than its pinned length is refused', () => {
	assert.throws(
		() => buildStickerExifPayload({ packId: 'pack-1', emojis: lyingEmojis(3, 2) }),
		exifInvalid
	)
})

test('item 139: a non-number emojis length is refused', () => {
	assert.throws(
		() => buildStickerExifPayload({ packId: 'pack-1', emojis: lyingEmojis('bogus', 1) }),
		exifInvalid
	)
})

test('item 139 control: an honest emojis list still builds', () => {
	const exif = buildStickerExifPayload({ packId: 'pack-1', emojis: ['😀', '🎉'] })
	const read = readStickerExifFromWebP(writeWebpExif(vp8lWebp(), exif))
	assert.deepEqual(read?.emojis, ['😀', '🎉'])
})
