// fix2234 (HB-1073 addendum 31): image bytes carrying a
// definitive refusal field still proved dimensions and a
// container through the compute surfaces. The shared
// metadataBytes gate now computes nothing from them, the
// undefined an error-only input already earns; empty
// refusal fields stay lawful. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { gifImageDimensions, jpegFrameDimensions, pngImageDimensions, sniffMediaContainer } from '../dist/esm/services/media-inspect.js'

const concat = (...parts) => {
	const total = parts.reduce((n, p) => n + p.length, 0)
	const buf = new Uint8Array(total)
	let at = 0
	for (const p of parts) {
		buf.set(p, at)
		at += p.length
	}
	return buf
}
const jpegOf = (width, height) => {
	const app0 = new Uint8Array([0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00])
	const sof = new Uint8Array(19)
	sof[0] = 0xff
	sof[1] = 0xc0
	sof[2] = 0x00
	sof[3] = 0x11
	sof[4] = 0x08
	sof[5] = (height >> 8) & 0xff
	sof[6] = height & 0xff
	sof[7] = (width >> 8) & 0xff
	sof[8] = width & 0xff
	sof[9] = 0x03
	sof.set([0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01], 10)
	return concat(new Uint8Array([0xff, 0xd8]), app0, sof, new Uint8Array([0xff, 0xd9]))
}
const pngOf = (width, height) => {
	const bytes = new Uint8Array(8 + 4 + 4 + 13 + 4)
	bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0)
	bytes.set([0x00, 0x00, 0x00, 0x0d], 8)
	bytes.set([...'IHDR'].map((c) => c.charCodeAt(0)), 12)
	const view = new DataView(bytes.buffer)
	view.setUint32(16, width)
	view.setUint32(20, height)
	bytes.set([8, 6, 0, 0, 0], 24)
	return bytes
}
const gifOf = (width, height) => {
	const bytes = new Uint8Array(13)
	bytes.set([...'GIF89a'].map((c) => c.charCodeAt(0)), 0)
	const view = new DataView(bytes.buffer)
	view.setUint16(6, width, true)
	view.setUint16(8, height, true)
	return bytes
}
const withRefusal = (bytes, refusal) => {
	const refused = new Uint8Array(bytes)
	Object.assign(refused, refusal)
	return refused
}
const JPEG = jpegOf(640, 480)
const PNG = pngOf(640, 480)
const GIF = gifOf(640, 480)

for (const [label, refusal] of [
	['error', { error: 'read failed' }],
	['acknowledged-false', { acknowledged: false }],
	['errors-envelope', { errors: [{ message: 'read failed' }] }]
]) {
	test(`fix2234: image bytes with ${label} prove no dimensions and no container`, () => {
		assert.equal(jpegFrameDimensions(withRefusal(JPEG, refusal)), undefined)
		assert.equal(pngImageDimensions(withRefusal(PNG, refusal)), undefined)
		assert.equal(gifImageDimensions(withRefusal(GIF, refusal)), undefined)
		assert.equal(sniffMediaContainer(withRefusal(JPEG, refusal)), undefined)
	})
}

test('fix2234 contrast: error-only input keeps the undefined verdict', () => {
	assert.equal(jpegFrameDimensions({ error: 'read failed' }), undefined)
	assert.equal(pngImageDimensions({ error: 'read failed' }), undefined)
	assert.equal(gifImageDimensions({ error: 'read failed' }), undefined)
	assert.equal(sniffMediaContainer({ error: 'read failed' }), undefined)
})

test('fix2234 control: clean and empty-refusal bytes still prove 640x480 and the container', () => {
	for (const refusal of [{}, { error: '', errors: [], acknowledged: true }]) {
		assert.deepEqual(jpegFrameDimensions(withRefusal(JPEG, refusal)), { width: 640, height: 480 })
		assert.deepEqual(pngImageDimensions(withRefusal(PNG, refusal)), { width: 640, height: 480 })
		assert.deepEqual(gifImageDimensions(withRefusal(GIF, refusal)), { width: 640, height: 480 })
		assert.equal(sniffMediaContainer(withRefusal(JPEG, refusal))?.container, 'jpeg')
	}
})
