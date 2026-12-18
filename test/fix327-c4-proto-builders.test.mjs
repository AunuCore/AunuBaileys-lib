// fix327-c4-proto-builders.test.mjs — batch 3.0.27
// cluster C4-media, message-proto items:
// - 78 (HB-982 add. 158, fix1144): mediaBytes
//   past the 1 GiB download ceiling without a
//   fileLength claim passed the builder — copied,
//   hashed and encrypted with no intrinsic cap.
// - 79 (HB-1004 add. 333, fix1145): the media
//   builders read mediaBytes up to three times
//   (hash verification, seconds, dimensions), so
//   a flipping getter stamped one blob's facts
//   onto a proto carrying another blob's hash.
// - 82 (HB-1087, fix1148): BotCapabilityType
//   names 91–100 were missing from
//   BOT_CAPABILITY_TYPES, so the names were
//   refused while the same numbers encoded.
// Trials fail without the fixes; controls pin the
// honest builds. Fully offline.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { BOT_CAPABILITY_TYPES, buildMessageProto, parseMessageProto } from '../dist/esm/services/message-proto.js'

const sha = (bytes) => new Uint8Array(createHash('sha256').update(bytes).digest())
const hasCode = (code) => (err) => err && err.code === code

const u32be = (n) => new Uint8Array([(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff])
const box = (type, payload) => {
	const out = new Uint8Array(8 + payload.length)
	out.set(u32be(out.length), 0)
	out.set(new TextEncoder().encode(type), 4)
	out.set(payload, 8)
	return out
}
const concat = (...parts) => {
	const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
	let at = 0
	for (const p of parts) {
		out.set(p, at)
		at += p.length
	}

	return out
}
const mvhdV0 = (timescale, duration) => {
	const payload = new Uint8Array(20)
	payload.set(u32be(timescale), 12)
	payload.set(u32be(duration), 16)
	return box('mvhd', payload)
}
const tkhd = (width, height) => {
	const payload = new Uint8Array(84)
	// HB-1073 addendum 17 (fix1177): track_enabled flag.
	payload[3] = 1
	payload.set(u32be(width * 65536), 76)
	payload.set(u32be(height * 65536), 80)
	return box('tkhd', payload)
}
const hdlr = (handler) => {
	const payload = new Uint8Array(24)
	payload.set(new TextEncoder().encode(handler), 8)
	return box('hdlr', payload)
}
const mp4Video = () =>
	concat(
		box('ftyp', new TextEncoder().encode('isom0000isom')),
		box('moov', concat(mvhdV0(1000, 5000), box('trak', concat(tkhd(640, 480), box('mdia', hdlr('vide'))))))
	)
const mp3Frame = () => {
	const frame = new Uint8Array(417)
	frame[0] = 0xff
	frame[1] = 0xfb
	frame[2] = 0x90
	return frame
}
const mp3 = (frames) => concat(...Array.from({ length: frames }, () => mp3Frame()))

// The plaintext hash pair (fileEncSha256 === fileSha256)
// needs no media key, so the claims below judge the
// bytes without an encryption leg.
const videoWithBytes = (mediaBytes, extra = {}) => {
	const digest = sha(mediaBytes)
	return {
		video: {
			url: 'https://mmg.whatsapp.net/m/abc',
			mimetype: 'video/mp4',
			directPath: '/m/abc',
			fileSha256: digest,
			fileEncSha256: digest,
			...extra
		}
	}
}

// ---- item 78: intrinsic mediaBytes cap ---------------------------------------------

test('fix1144: mediaBytes past 1 GiB without a fileLength claim refuses at the builder', () => {
	const big = new Uint8Array(1024 * 1024 * 1024 + 64)
	assert.throws(
		() => buildMessageProto(videoWithBytes(big, { mediaBytes: big })),
		hasCode('content/invalid-number'),
		'a blob no downloader accepts must not encode'
	)
})

test('fix1144 control: the same oversize bytes with a fileLength claim refuse the same way, small bytes build', () => {
	const big = new Uint8Array(1024 * 1024 * 1024 + 64)
	assert.throws(
		() => buildMessageProto(videoWithBytes(big, { mediaBytes: big, fileLength: big.length })),
		hasCode('content/invalid-number')
	)
	const small = mp4Video()
	const parsed = parseMessageProto(buildMessageProto(videoWithBytes(small, { mediaBytes: small, fileLength: small.length })))
	assert.equal(parsed.content.video.seconds, 5)
	assert.equal(parsed.content.video.fileLength, small.length)
})

// ---- item 79: one mediaBytes snapshot per builder -----------------------------------

test('fix1145: a flipping mediaBytes getter cannot stamp one blob facts onto another blob hash (video)', () => {
	const bytesA = mp4Video() // proves 5s, 640x480
	const bytesB = new Uint8Array([1, 2, 3, 4]) // proves nothing
	const content = videoWithBytes(bytesB)
	let reads = 0
	Object.defineProperty(content.video, 'mediaBytes', {
		get() {
			reads += 1
			return reads === 1 ? bytesB : bytesA
		}
	})
	const parsed = parseMessageProto(buildMessageProto(content))
	assert.equal(reads, 1, 'the builder reads mediaBytes exactly once')
	assert.deepEqual(parsed.content.video.fileSha256, sha(bytesB), 'the proto carries the verified blob hash')
	assert.equal(parsed.content.video.seconds, undefined, 'no seconds from the flipped blob')
	assert.equal(parsed.content.video.width, undefined)
	assert.equal(parsed.content.video.height, undefined)
})

test('fix1145: a flipping mediaBytes getter cannot stamp one blob facts onto another blob hash (audio)', () => {
	const bytesA = mp3(100) // proves 3s
	const bytesB = new Uint8Array([9, 9, 9]) // proves nothing
	const digest = sha(bytesB)
	const audio = {
		url: 'https://mmg.whatsapp.net/m/abc',
		mimetype: 'audio/mpeg',
		directPath: '/m/abc',
		fileSha256: digest,
		fileEncSha256: digest
	}
	let reads = 0
	Object.defineProperty(audio, 'mediaBytes', {
		get() {
			reads += 1
			return reads === 1 ? bytesB : bytesA
		}
	})
	const parsed = parseMessageProto(buildMessageProto({ audio }))
	assert.equal(reads, 1)
	assert.deepEqual(parsed.content.audio.fileSha256, sha(bytesB))
	assert.equal(parsed.content.audio.seconds, undefined, 'no seconds from the flipped blob')
})

test('fix1145: the quoted-preview builder judges mediaBytes once instead of skipping its shape', () => {
	// The preview core used to read mediaBytes only
	// when a fileLength claim rode along, and the
	// seconds reader returns an explicit claim before
	// judging the bytes — so a preview audio carrying
	// explicit seconds and a non-bytes mediaBytes
	// encoded with the garbage never judged, where
	// the full builder refuses it. The preview now
	// takes the same single snapshot and judges it.
	const content = {
		extendedText: {
			text: 'kutip',
			quoted: {
				id: 'QMSG1',
				chat: '628111@s.whatsapp.net',
				sender: '628222@s.whatsapp.net',
				stub: { audio: { mimetype: 'audio/mpeg', seconds: 7, mediaBytes: 'not-bytes' } }
			}
		}
	}
	assert.throws(() => buildMessageProto(content), hasCode('content/invalid-bytes'))
})

test('fix1145 control: quoted-preview facts stay consistent with the snapshotted blob', () => {
	const bytesA = mp4Video()
	const bytesB = new Uint8Array([1, 2, 3, 4])
	const stub = videoWithBytes(bytesB, { fileLength: bytesB.length })
	let reads = 0
	Object.defineProperty(stub.video, 'mediaBytes', {
		enumerable: true,
		get() {
			reads += 1
			return reads === 1 ? bytesB : bytesA
		}
	})
	const content = {
		extendedText: {
			text: 'kutip',
			quoted: { id: 'QMSG1', chat: '628111@s.whatsapp.net', sender: '628222@s.whatsapp.net', stub }
		}
	}
	const parsed = parseMessageProto(buildMessageProto(content))
	assert.equal(reads, 1, 'mediaBytes is read exactly once across the preview build')
	const preview = parsed.content.extendedText.quoted.stub.video
	assert.equal(preview.fileLength, bytesB.length)
	assert.equal(preview.seconds, undefined, 'no seconds from the flipped blob')
	assert.equal(preview.width, undefined)
})

test('fix1145 control: stable mediaBytes still stamp the computed facts', () => {
	const bytes = mp4Video()
	const parsed = parseMessageProto(buildMessageProto(videoWithBytes(bytes, { mediaBytes: bytes })))
	assert.equal(parsed.content.video.seconds, 5)
	assert.equal(parsed.content.video.width, 640)
	assert.equal(parsed.content.video.height, 480)
	assert.deepEqual(parsed.content.video.fileSha256, sha(bytes))
})

// ---- item 82: BotCapabilityType names 91–100 ------------------------------------------

test('fix1148: BotCapabilityType names 91–100 resolve to their recorded numbers', () => {
	assert.equal(BOT_CAPABILITY_TYPES.AI_RICH_RESPONSE_INLINE_MEDIA_LIGHTBOX_ENABLED, 91)
	assert.equal(BOT_CAPABILITY_TYPES.HATCH_DEVICE_NODE_HOST, 92)
	assert.equal(BOT_CAPABILITY_TYPES.AI_MUSE_JARVIS_PAYLOAD_GZIP_ENABLED, 93)
	assert.equal(BOT_CAPABILITY_TYPES.AI_RICH_RESPONSE_A2UI_CARDS_ENABLED, 94)
	assert.equal(BOT_CAPABILITY_TYPES.AI_RICH_RESPONSE_READ_ALOUD_LENGTH_APPROXIMATION_ENABLED, 95)
	assert.equal(BOT_CAPABILITY_TYPES.AI_RICH_RESPONSE_READ_ALOUD_ACTION_TRAY_ENABLED, 96)
	assert.equal(BOT_CAPABILITY_TYPES.RICH_RESPONSE_SIDE_BY_SIDE_PARALLEL_STREAMING, 97)
	assert.equal(BOT_CAPABILITY_TYPES.AI_MUSE_WALLET_SETUP_UR_ENABLED, 98)
	assert.equal(BOT_CAPABILITY_TYPES.AI_MUSE_WALLET_SETUP_ADD_CARD_ENABLED, 99)
	assert.equal(BOT_CAPABILITY_TYPES.AI_MUSE_CONNECTOR_RECONNECT_CARD_ENABLED, 100)
})

test('fix1148: capability names 91–100 encode and round-trip', () => {
	const parsed = parseMessageProto(
		buildMessageProto({
			richTagCard: { text: 'Halo', caps: ['AI_RICH_RESPONSE_INLINE_MEDIA_LIGHTBOX_ENABLED', 'AI_MUSE_CONNECTOR_RECONNECT_CARD_ENABLED'] }
		})
	)
	assert.deepEqual(parsed.content.richTagCard.caps, [91, 100])
})

test('fix1148 control: numeric caps and earlier names still encode, unknown names still refuse', () => {
	const parsed = parseMessageProto(buildMessageProto({ richTagCard: { text: 'Halo', caps: [6, 100] } }))
	assert.deepEqual(parsed.content.richTagCard.caps, [6, 100])
	assert.throws(
		() => buildMessageProto({ richTagCard: { text: 'Halo', caps: ['TIDAK_TERCATAT'] } }),
		(err) => err && typeof err.code === 'string' && err.code.startsWith('content/')
	)
})
