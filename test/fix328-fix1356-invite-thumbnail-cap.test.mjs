// fix328-fix1356 — batch 3.0.28 feature-fix (HB-982
// addendum 171, run-3010 hunt): the 256 KiB thumbnail
// cap was skipped by the three new thumbnail fields
// (newsletterFollowerInvite/newsletterAdminInvite
// jpegThumbnail, statusQuoted thumbnail) on both
// encode and parse. They now take the same thumbnail
// domain as media thumbnails.

import assert from 'node:assert/strict'
import test from 'node:test'

import { buildMessageProto, parseMessageProto } from '../dist/esm/services/message-proto.js'

const CHANNEL = '120363123456789012@newsletter'
const CAP = 256 * 1024

test('fix1356: invite/statusQuoted thumbnails over the cap refuse at encode', () => {
	const overCap = new Uint8Array(CAP + 1)
	assert.throws(() => buildMessageProto({ newsletterFollowerInvite: { newsletterJid: CHANNEL, jpegThumbnail: overCap } }), /invalid-bytes|at most/)
	assert.throws(() => buildMessageProto({ newsletterAdminInvite: { newsletterJid: CHANNEL, jpegThumbnail: overCap } }), /invalid-bytes|at most/)
	assert.throws(() => buildMessageProto({ statusQuoted: { type: 1, thumbnail: overCap } }), /invalid-bytes|at most/)
})

test('fix1356: at-cap thumbnails still encode and round-trip', () => {
	// fix2122 (batch 3.1.4): the thumbnail must also prove a
	// readable JPEG frame, so the at-cap fixture opens with
	// a real SOI + SOF0 (16x16) + EOI frame and pads to
	// exactly the cap; the cap-boundary assertion is unchanged.
	const atCap = new Uint8Array(CAP).fill(7)
	atCap.set([
		0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x10, 0x00, 0x10, 0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01, 0xff, 0xd9
	])
	const parsed = parseMessageProto(buildMessageProto({ newsletterFollowerInvite: { newsletterJid: CHANNEL, jpegThumbnail: atCap } }))
	assert.equal(parsed.content.newsletterFollowerInvite.jpegThumbnail.length, CAP)
})

test('fix1356: an over-cap wire thumbnail reads as absent at parse', () => {
	// Hand-build a follower-invite proto (field 113)
	// carrying a 300 KiB jpegThumbnail (field 3): the
	// parse must drop the preview, not retain it.
	const varint = (value) => {
		const out = []
		let rest = value
		do {
			let byte = rest % 128
			rest = Math.floor(rest / 128)
			if (rest > 0) {
				byte |= 0x80
			}

			out.push(byte)
		} while (rest > 0)
		return out
	}
	const fieldBytes = (field, bytes) => [...varint(field * 8 + 2), ...varint(bytes.length), ...bytes]
	const inner = new Uint8Array([
		...fieldBytes(1, new TextEncoder().encode(CHANNEL)),
		...fieldBytes(3, new Uint8Array(300 * 1024).fill(3))
	])
	const proto = new Uint8Array(fieldBytes(113, inner))
	const parsed = parseMessageProto(proto)
	assert.equal(parsed.content.newsletterFollowerInvite.newsletterJid, CHANNEL)
	assert.equal(parsed.content.newsletterFollowerInvite.jpegThumbnail, undefined)
})
