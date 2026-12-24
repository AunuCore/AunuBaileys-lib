// fix2122 (HB-957 addendum 13): optThumbnailBytes judged
// only non-empty + the 256 KiB cap, so plain text or a PNG
// stamped into jpegThumbnail and only the receiver's JPEG
// decoder refused it. The bytes must now prove a readable
// JPEG frame. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { buildMessageProto, parseMessageProto } from '../dist/esm/services/message-proto.js'

// SOI + SOF0 (16x16) + EOI: a frame the in-tree SOF walk proves.
const JPEG = new Uint8Array([
	0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x10, 0x00, 0x10, 0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01, 0xff, 0xd9
])
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d])

for (const [label, thumb] of [
	['plain text', new TextEncoder().encode('not a jpeg at all, just text bytes')],
	['png bytes', PNG],
	['soi without a frame', new Uint8Array([0xff, 0xd8, 0xff, 0xd9])],
	['garbage under the cap', new Uint8Array(1024).fill(3)]
]) {
	test(`fix2122: a ${label} jpegThumbnail refuses invalid-bytes`, () => {
		assert.throws(
			() => buildMessageProto({ extendedText: { text: 'halo', jpegThumbnail: thumb } }),
			(err) => err.code === 'content/invalid-bytes'
		)
	})
}

test('fix2122 control: a real JPEG thumbnail encodes and parses back', () => {
	const built = buildMessageProto({ extendedText: { text: 'halo', jpegThumbnail: JPEG } })
	const parsed = parseMessageProto(built)
	assert.deepEqual([...parsed.content.extendedText.jpegThumbnail], [...JPEG])
})

test('fix2122 control: no thumbnail and the oversize cap verdict stand', () => {
	assert.ok(buildMessageProto({ extendedText: { text: 'halo' } }).length > 0)
	assert.throws(
		() => buildMessageProto({ extendedText: { text: 'halo', jpegThumbnail: new Uint8Array(256 * 1024 + 1) } }),
		(err) => err.code === 'content/invalid-bytes'
	)
})
