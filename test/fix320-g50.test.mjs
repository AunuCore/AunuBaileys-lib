// fix320-g50.test.mjs — batch 3.0.20 group G50 (run-2754,
// focus 5 media) regressions, items 669-697:
//
//   HB-1018 add. 86 (669): the media encoder published
//   undownloadable protos — no mediaKey and no plaintext
//   hash pair encoded fine.
//   HB-1018 add. 87 (670): encoder mimetype/fileName had
//   no domain binding (text/html image, traversal name).
//   HB-957 add. 3 (671): PhotoReactions cached an upload
//   descriptor never verified against the WebP bytes.
//   HB-723 add. 7 (672): <rmr> child attributes injected
//   an unchecked participant into media-retry updates.
//   HB-801 add. 5 (673): Ogg stream shape residue
//   (granules, OpusHead version/channels, OpusTags,
//   reserved header bits) read as complete.
//   HB-1037 add. 3 (674): WebP container coherence
//   residue — imageless/giant VP8X, bad VP8L signature,
//   interframes, flag/chunk mismatches, frame overflow.
//   HB-878 add. 20 (675): link-preview userinfo reached
//   matchedText; the music predicate took control-bearing
//   hosts and dead trailing-dot entries.
//   HB-878 add. 21 (676): redirect Location had no
//   locator cap.
//   HB-1021 add. 1 (677): directPath validation was
//   bypassed by URL-normalisation equivalents.
//   HB-609 add. 64 (678): proto decode was first-wins
//   and wrong-wire entries shadowed valid ones.
//   HB-609 add. 65 (679): a corrupt first TIFF 0x5741
//   entry shadowed a valid second one.
//   HB-1022 add. 1 (680): media wire numbers were parsed
//   unsafe and encoded without semantic ceilings.
//   HB-729 add. 14 (681): the encoder silently dropped
//   caption/thumbnail on shapes without those slots and
//   coerced ptv.
//   HB-1041 add. 1 (682): stickerAudio encoding dropped
//   the sticker width/height and forced isAnimated.
//   HB-1041 add. 2 (683): sound-sticker audio was never
//   probed — text bytes stamped opus + caller seconds.
//   HB-1004 add. 175 (684): host/Proxy throw residue on
//   the media surfaces escaped raw.
//   HB-1004 add. 176 (685): descriptor snapshots aliased
//   nested objects; readWebpExifData returned a live view.
//   HB-795 add. 40 (686): EXIF emojis:[] wrote a payload
//   the reader read as absent.
//   HB-858 add. 9 (687): photo requireKey silently
//   dropped malformed participant/fromMe and took any id.
//   HB-858 add. 10 (688): status-sticker ghost targets
//   earned the deferred verdict instead of invalid-input.
//   HB-633 add. 10 (689): media-inspect descent lookahead
//   spent a fresh budget and shared its seen set.
//   HB-831 add. 2 (690): far-future reaction taps were
//   handled.
//   HB-877 add. 14 (691): a resume 416 ignored the known
//   total and a fabricated range total made an incomplete
//   blob fail terminally instead of failing over.
//   HB-853 add. 6 (692): plaintext view-once media
//   without a mediaKey was unreachable.
//   HB-676 add. 96 (693): readBoundedBody residue —
//   detached ArrayBuffer, truthy non-boolean done.
//   HB-676 add. 97 (694): an unvalidated viewOnce enum
//   leaked a session-class error.
//   HB-982 add. 95 (695): photo stickers had no byte cap
//   and mentions truncated silently before dedupe.
//   HB-982 add. 96 (696): zero-segment Ogg pages
//   amplified packet allocation ~900x.
//   HB-982 add. 97 (697): waveform bytes had no cap.
//
// Trials mirror the run-2754 hunt probe facets and fail
// without their fix; controls pin the behaviour that must
// not change. Fully offline against fake ports.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { KernelError } from '../dist/esm/kernel/errors.js'
import { EngineSignalProvider } from '../dist/esm/signal/index.js'
import { buildSocialPreview } from '../dist/esm/services/link-preview.js'
import { MediaService, isValidMediaDirectPath } from '../dist/esm/services/media.js'
import { inspectMediaDownload } from '../dist/esm/services/media-inspect.js'
import { buildMessageProto, parseMessageProto } from '../dist/esm/services/message-proto.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'
import { parseOggOpusPackets, repacketizeOggOpusToCode3 } from '../dist/esm/services/ogg-opus.js'
import { PhotoReactions, ReactionTapWatcher } from '../dist/esm/services/photo-reactions.js'
import { buildSoundSticker } from '../dist/esm/services/sound-sticker.js'
import { buildChannelSticker, buildMessageSticker, isMusicHostAllowed, parseMusicUrlHost } from '../dist/esm/services/status-stickers.js'
import { buildSticker, inspectStickerWebp } from '../dist/esm/services/sticker.js'
import { buildExifChunkData, buildStickerExifPayload, readStickerExifFromWebP, readWebpExifData, webpCanvasSize, webpIsAnimated, writeWebpExif } from '../dist/esm/services/sticker-exif.js'
import { ViewOnceDownloader, hasUsableMediaCredentials } from '../dist/esm/services/view-once-download.js'

const hasCode = (code) => (err) => err instanceof KernelError && err.code === code
const sha = (bytes) => new Uint8Array(createHash('sha256').update(bytes).digest())
const KEY32 = new Uint8Array(32).fill(7)

// ---- WebP builders -----------------------------------------------------------

const chunk = (fourCC, data) => {
	const out = new Uint8Array(8 + data.length + (data.length % 2))
	out.set([...fourCC].map((c) => c.charCodeAt(0)), 0)
	new DataView(out.buffer).setUint32(4, data.length, true)
	out.set(data, 8)
	return out
}

const webpOf = (chunks) => {
	const body = chunks.reduce((n, c) => n + c.length, 0)
	const out = new Uint8Array(12 + body)
	out.set([0x52, 0x49, 0x46, 0x46], 0)
	new DataView(out.buffer).setUint32(4, 4 + body, true)
	out.set([0x57, 0x45, 0x42, 0x50], 8)
	let at = 12
	for (const c of chunks) {
		out.set(c, at)
		at += c.length
	}

	return out
}

const vp8lData = (w, h, versionBits = 0) => {
	const bits = ((w - 1) | ((h - 1) << 14) | (versionBits << 29)) >>> 0
	const data = new Uint8Array(15)
	data[0] = 0x2f
	new DataView(data.buffer).setUint32(1, bits, true)
	return data
}

const vp8l = (w, h, v = 0) => chunk('VP8L', vp8lData(w, h, v))

const vp8xData = (w, h, flags = 0, extra = 0, reserved = 0) => {
	const data = new Uint8Array(10 + extra)
	data[0] = flags
	data[1] = reserved
	data[4] = (w - 1) & 0xff
	data[5] = ((w - 1) >> 8) & 0xff
	data[6] = ((w - 1) >> 16) & 0xff
	data[7] = (h - 1) & 0xff
	data[8] = ((h - 1) >> 8) & 0xff
	data[9] = ((h - 1) >> 16) & 0xff
	return data
}

const vp8x = (w, h, flags = 0, extra = 0, reserved = 0) => chunk('VP8X', vp8xData(w, h, flags, extra, reserved))

const vp8 = (w, h, keyframe = true) => {
	const data = new Uint8Array(15)
	// HB-1037 addendum 12: the frame tag's frameSize must
	// cover the dimension bytes (7 of the 12 payload bytes).
	data[0] = (keyframe ? 0x10 : 0x11) | (7 << 5)
	data[3] = 0x9d
	data[4] = 0x01
	data[5] = 0x2a
	data[6] = w & 0xff
	data[7] = (w >> 8) & 0xff
	data[8] = h & 0xff
	data[9] = (h >> 8) & 0xff
	return chunk('VP8 ', data)
}

const anim = () => chunk('ANIM', new Uint8Array([0, 0, 0, 0, 0, 0]))

const anmf = (x, y, w, h, withImage = true) => {
	const data = new Uint8Array(16)
	const put24 = (off, v) => {
		data[off] = v & 0xff
		data[off + 1] = (v >> 8) & 0xff
		data[off + 2] = (v >> 16) & 0xff
	}

	put24(0, x)
	put24(3, y)
	put24(6, w - 1)
	put24(9, h - 1)
	return chunk('ANMF', withImage ? new Uint8Array([...data, ...vp8l(w, h)]) : data)
}

const WEBP = webpOf([vp8l(10, 12)])

// ---- Ogg builders ------------------------------------------------------------

const OGG_CRC_TABLE = (() => {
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
		crc = (((crc << 8) >>> 0) ^ OGG_CRC_TABLE[((crc >>> 24) & 0xff) ^ page[i]]) >>> 0
	}

	return crc >>> 0
}

const oggPage = (headerType, granule, serial, seq, packet) => {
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
	view.setUint32(14, serial >>> 0, true)
	view.setUint32(18, seq >>> 0, true)
	page[26] = segs.length
	page.set(segs, 27)
	page.set(packet, 27 + segs.length)
	view.setUint32(22, oggCrc(page), true)
	return page
}

const opusHead = (version = 1, channels = 1) => {
	const head = new Uint8Array(19)
	head.set([...'OpusHead'].map((c) => c.charCodeAt(0)), 0)
	head[8] = version
	head[9] = channels
	head[10] = 0x38
	head[11] = 0x01
	new DataView(head.buffer).setUint32(12, 48000, true)
	return head
}

const opusTags = (vendorLen = 0) => {
	const tags = new Uint8Array(16)
	tags.set([...'OpusTags'].map((c) => c.charCodeAt(0)), 0)
	new DataView(tags.buffer).setUint32(8, vendorLen, true)
	return tags
}

// One code-0 audio packet: TOC config 1 (20 ms at 48 kHz = 960 samples).
const audioPacket = (n) => new Uint8Array([8, n, n + 1, n + 2])

const oggStream = ({ bosGranule = 0, audioGranule = 1272, lastGranule = 2232, headVersion = 1, channels = 1, vendorLen = 0, reservedBits = 0, audioPackets = 2 } = {}) => {
	const pages = [oggPage(0x02 | reservedBits, bosGranule, 42, 0, opusHead(headVersion, channels)), oggPage(0x00, 0, 42, 1, opusTags(vendorLen))]
	for (let i = 0; i < audioPackets; i++) {
		// HB-1041 addendum 5 (batch 3.0.23 item 48): intermediate
		// granules must equal preSkip + cumulative exactly, so
		// the fixture advances from the first granule by one
		// packet (960 samples) per page instead of multiplying.
		const granule = i === audioPackets - 1 ? lastGranule : audioGranule + 960 * i
		pages.push(oggPage(i === audioPackets - 1 ? 0x04 : 0x00, granule, 42, 2 + i, audioPacket(i + 1)))
	}

	const out = new Uint8Array(pages.reduce((n, p) => n + p.length, 0))
	let at = 0
	for (const p of pages) {
		out.set(p, at)
		at += p.length
	}

	return out
}

// ---- HB-1018 add. 86 (669): keyless encoder ----------------------------------

test('HB-1018 add. 86: media without a key or the plaintext pair is refused at encode', async () => {
	const img = { url: 'https://mmg.whatsapp.net/v/i1', directPath: '/v/i1', mimetype: 'image/jpeg', fileSha256: sha(new Uint8Array([1])) }
	assert.throws(() => buildMessageProto({ image: { ...img } }), hasCode('content/invalid-media-key'))
	assert.throws(() => buildMessageProto({ image: { ...img, fileEncSha256: sha(new Uint8Array([2])) } }), hasCode('content/invalid-media-key'))
	assert.ok(buildMessageProto({ image: { ...img, mediaKey: KEY32 } }).length > 0)
	assert.ok(buildMessageProto({ image: { ...img, fileEncSha256: img.fileSha256 } }).length > 0)

	const keylessUpload = async (bytes) => ({ url: 'https://mmg.whatsapp.net/v/s1', directPath: '/v/s1', fileSha256: sha(bytes) })
	await assert.rejects(() => buildSticker(keylessUpload, WEBP), (err) => err instanceof KernelError)
})

// ---- HB-1018 add. 87 (670): mimetype/fileName domains ------------------------

test('HB-1018 add. 87: encoder mimetype and fileName are bound to their domains', () => {
	const img = { url: 'https://mmg.whatsapp.net/v/i1', fileSha256: sha(new Uint8Array([1])), mediaKey: KEY32 }
	assert.throws(() => buildMessageProto({ image: { ...img, mimetype: 'text/html' } }), hasCode('content/invalid-mimetype'))
	assert.throws(() => buildMessageProto({ image: { ...img, mimetype: '   ' } }), hasCode('content/invalid-mimetype'))
	assert.throws(() => buildMessageProto({ audio: { ...img, mimetype: 'image/jpeg' } }), hasCode('content/invalid-mimetype'))
	assert.ok(buildMessageProto({ image: { ...img, mimetype: 'image/jpeg' } }).length > 0)
	assert.ok(buildMessageProto({ audio: { ...img, mimetype: 'audio/ogg; codecs=opus' } }).length > 0)

	const doc = { url: 'https://mmg.whatsapp.net/v/d1', mimetype: 'application/pdf', fileSha256: sha(new Uint8Array([1])), mediaKey: KEY32 }
	assert.throws(() => buildMessageProto({ document: { ...doc, fileName: '../../../tmp/x' } }), hasCode('content/invalid-file-name'))
	assert.throws(() => buildMessageProto({ document: { ...doc, fileName: 'a\\b.pdf' } }), hasCode('content/invalid-file-name'))
	assert.ok(buildMessageProto({ document: { ...doc, fileName: 'report final.pdf' } }).length > 0)
})

// ---- HB-957 add. 3 (671): photo descriptor bound to bytes --------------------

test('HB-957 add. 3: a lying photo descriptor is refused before the cache', async () => {
	const state = { uploads: 0, sends: [] }
	const pr = new PhotoReactions({
		upload: async (bytes) => {
			state.uploads += 1
			return { url: 'https://mmg.whatsapp.net/v/s1', directPath: '/v/s1', mimetype: 'image/png', fileSha256: sha(bytes), mediaKey: KEY32, fileLength: 999999, width: 1, height: 1, isAnimated: true }
		},
		send: async (chat, content) => {
			state.sends.push(content.sticker)
		},
		sleep: async () => {}
	})
	await assert.rejects(() => pr.sendStickerReaction({ chat: '628111@s.whatsapp.net', id: 'M1' }, WEBP), hasCode('runtime/photo-reaction-invalid-upload'))
	assert.equal(state.sends.length, 0)
	assert.equal(pr.cachedUploads, 0)
	await assert.rejects(() => pr.sendStickerReaction({ chat: '628111@s.whatsapp.net', id: 'M2' }, WEBP), hasCode('runtime/photo-reaction-invalid-upload'))
	assert.equal(state.uploads, 2, 'a refused descriptor is never cached: the retry uploads again')

	const honest = { uploads: 0, sends: [] }
	const pr2 = new PhotoReactions({
		upload: async (bytes) => {
			honest.uploads += 1
			return { url: 'https://mmg.whatsapp.net/v/s1', directPath: '/v/s1', mimetype: 'image/webp', fileSha256: sha(bytes), mediaKey: KEY32, fileLength: bytes.length, width: 10, height: 12 }
		},
		send: async (chat, content) => {
			honest.sends.push(content.sticker)
		},
		sleep: async () => {}
	})
	await pr2.sendStickerReaction({ chat: '628111@s.whatsapp.net', id: 'M1' }, WEBP)
	assert.equal(honest.sends[0]?.fileLength, WEBP.length)
	assert.equal(pr2.cachedUploads, 1)
})

// ---- HB-723 add. 7 (672): rmr participant injection --------------------------

test('HB-723 add. 7: an <rmr> participant is bound like the stanza participant', async () => {
	class FakeMsgPort {
		constructor(signal) {
			this.signal = signal
			this.identity = new IdentityMap()
			this.sent = []
			this.handlers = new Map()
		}

		sendNode(node) {
			this.sent.push(node)
		}

		async query() {
			throw new Error('unused')
		}

		onNode(tag, handler) {
			if (!this.handlers.has(tag)) {
				this.handlers.set(tag, new Set())
			}

			this.handlers.get(tag).add(handler)
			return () => this.handlers.get(tag).delete(handler)
		}

		state() {
			return 'registered'
		}

		creds() {
			return { me: { id: '628999@s.whatsapp.net' } }
		}

		inject(node) {
			for (const h of [...(this.handlers.get(node.tag) ?? [])]) {
				h(node)
			}
		}
	}

	const port = new FakeMsgPort(new EngineSignalProvider())
	const bus = new TypedBus()
	const updates = []
	bus.on('messages.media-update', (e) => updates.push(e))
	const svc = new MessagesService(port, bus, { store: new MemoryMessageStore(), sleep: async () => {} })
	svc.start()
	const injectMR = async (attrs, rmrAttrs) => {
		updates.length = 0
		port.inject({ tag: 'receipt', attrs: { id: 'M1', type: 'mediaretry', ...attrs }, content: [{ tag: 'rmr', attrs: rmrAttrs, content: new Uint8Array([1]) }] })
		await new Promise((r) => setTimeout(r, 30))
		return updates.flatMap((e) => e.updates)
	}

	const t1 = await injectMR({ from: '123@g.us' }, { participant: '120363000000000000@newsletter' })
	assert.equal(t1[0]?.participant, undefined)
	assert.equal(t1[0]?.chatId, '123@g.us')
	const t2 = await injectMR({ from: '123@g.us' }, { participant: 'abc' })
	assert.equal(t2[0]?.participant, undefined)
	const t3 = await injectMR({ from: '123@g.us', participant: '00628111:5@s.whatsapp.net' }, { participant: 'abc' })
	assert.equal(t3[0]?.participant, '628111@s.whatsapp.net')
	const t4 = await injectMR({ from: '123@g.us', participant: 'abc@evil.example' }, { participant: '00628222:3@s.whatsapp.net' })
	assert.equal(t4[0]?.participant, '628222@s.whatsapp.net')
	svc.dispose()
})

// ---- HB-801 add. 5 (673): Ogg shape residue ----------------------------------

test('HB-801 add. 5: Ogg granule/head/tags/reserved residue is not complete', () => {
	const control = oggStream()
	assert.equal(parseOggOpusPackets(control).complete, true)
	assert.notEqual(repacketizeOggOpusToCode3(control), control)

	for (const [label, stream] of [
		['bosGranule', oggStream({ bosGranule: 999999 })],
		['granuleDecrease', oggStream({ audioGranule: 5000, lastGranule: 100 })],
		['headVersion', oggStream({ headVersion: 9 })],
		['channels0', oggStream({ channels: 0 })],
		['tagsOverrun', oggStream({ vendorLen: 0xffffff00 })],
		['reservedBits', oggStream({ reservedBits: 0xf8 })],
		['audioGranuleZero', oggStream({ audioGranule: 0, lastGranule: 0 })]
	]) {
		assert.equal(parseOggOpusPackets(stream).complete, false, label)
		// HB-801 add. 12: untouched bytes as a copy.
		const out = repacketizeOggOpusToCode3(stream)
		assert.deepEqual(out, stream, label)
		assert.notEqual(out, stream, label)
	}
})

// ---- HB-1037 add. 3 (674): WebP container coherence --------------------------

test('HB-1037 add. 3: incoherent WebP containers carry no canvas verdict', () => {
	assert.deepEqual(webpCanvasSize(WEBP), { width: 10, height: 12 })
	assert.deepEqual(webpCanvasSize(webpOf([vp8(10, 12, true)])), { width: 10, height: 12 })

	assert.equal(webpCanvasSize(webpOf([vp8x(512, 512)])), undefined, 'VP8X without an image')
	assert.throws(() => inspectStickerWebp(webpOf([vp8x(512, 512)])), hasCode('service/invalid-request'))
	assert.equal(webpCanvasSize(webpOf([vp8x(100, 100), chunk('VP8L', new Uint8Array([0x00, 1, 2, 3, 4, 5]))])), undefined, 'bad VP8L signature')
	assert.equal(webpCanvasSize(webpOf([vp8x(16777216, 16777216, 0x02), anim()])), undefined, 'giant animated canvas without frames')
	assert.equal(webpCanvasSize(webpOf([vp8x(10, 12, 0, 0, 0xff), vp8l(10, 12)])), undefined, 'VP8X reserved byte')
	assert.equal(webpCanvasSize(webpOf([vp8x(10, 12, 0, 4), vp8l(10, 12)])), undefined, 'VP8X longer than 10')
	assert.equal(webpCanvasSize(webpOf([vp8l(10, 12, 3)])), undefined, 'VP8L version bits')
	assert.equal(webpCanvasSize(webpOf([vp8(10, 12, false)])), undefined, 'VP8 interframe only')
	assert.equal(webpCanvasSize(webpOf([vp8l(10, 12), vp8l(50, 50)])), undefined, 'duplicate image chunks')

	const animNoFlag = webpOf([vp8x(99, 99, 0x00), anim(), vp8l(10, 12)])
	assert.equal(webpCanvasSize(animNoFlag), undefined, 'ANIM without the animation flag')
	assert.equal(webpIsAnimated(animNoFlag), false)
	assert.throws(() => writeWebpExif(animNoFlag, buildExifChunkData({ 'sticker-pack-name': 'P' })), hasCode('service/invalid-request'))

	assert.equal(webpCanvasSize(webpOf([vp8x(20, 20, 0x02), anim(), anmf(15, 15, 20, 20)])), undefined, 'ANMF past the canvas')
	assert.equal(webpCanvasSize(webpOf([vp8x(10, 12, 0x00), vp8l(10, 12), chunk('EXIF', buildExifChunkData({ 'sticker-pack-name': 'P' }))])), undefined, 'EXIF chunk without the flag')
	assert.equal(webpCanvasSize(webpOf([vp8x(10, 12, 0x08), vp8l(10, 12)])), undefined, 'EXIF flag without the chunk')

	const animated = webpOf([vp8x(20, 20, 0x02), anim(), anmf(0, 0, 20, 20)])
	assert.deepEqual(webpCanvasSize(animated), { width: 20, height: 20 })
	assert.equal(webpIsAnimated(animated), true)
	assert.equal(inspectStickerWebp(animated).isAnimated, true)
})

// ---- HB-878 add. 20 (675): userinfo + music host -----------------------------

test('HB-878 add. 20: userinfo never reaches matchedText; music hosts canonicalise', () => {
	assert.throws(() => buildSocialPreview({ text: 'see', url: 'https://user:secret@example.com/page' }), hasCode('content/social-preview-invalid-input'))
	assert.equal(buildSocialPreview({ text: 'see', url: 'https://example.com/page' }).content.extendedText.matchedText, 'https://example.com/page')
	assert.throws(
		() => buildMessageProto({ extendedText: { text: 'see', matchedText: 'https://user:secret@example.com/page' } }),
		hasCode('content/invalid-url')
	)

	assert.equal(isMusicHostAllowed('https://exa\tmple.test/x', ['example.test']), false)
	assert.throws(() => parseMusicUrlHost('https://exa\tmple.test/x'), hasCode('content/music-invalid-url'))
	assert.equal(isMusicHostAllowed('https://example.test/x', ['example.test.']), true)
	assert.equal(isMusicHostAllowed('https://example.test./x', ['example.test']), true)
	assert.equal(isMusicHostAllowed('https://example.test/x', ['example.test']), true)
})

// ---- MediaService harness ----------------------------------------------------

const mediaConnResult = (hosts) => ({
	tag: 'iq',
	attrs: { type: 'result' },
	content: [{ tag: 'media_conn', attrs: { auth: 'AUTH1', ttl: '3600' }, content: hosts.map(([hostname, limit]) => ({ tag: 'host', attrs: { hostname, ...(limit !== undefined ? { maxContentLengthBytes: String(limit) } : {}) } })) }]
})

const mkMedia = (fetchFn, hosts = [['mmg.whatsapp.net', undefined]]) => {
	const port = { query: async () => mediaConnResult(hosts) }
	return new MediaService(port, undefined, { fetch: fetchFn, timeoutMs: 5000 })
}

const respOf = (blob, extra = {}) => ({
	ok: true,
	status: 200,
	json: async () => ({}),
	arrayBuffer: async () => blob.buffer.slice(blob.byteOffset, blob.byteOffset + blob.byteLength),
	body: null,
	headers: { get: (n) => (n === 'content-length' ? String(blob.length) : null) },
	...extra
})

const plainReq = (blob, url) => {
	const h = sha(blob)
	return { url, mediaType: 'image', fileSha256: h, fileEncSha256: h }
}

const streamFailResp = (chunkBytes, total) => {
	let reads = 0
	return {
		ok: true,
		status: 200,
		json: async () => ({}),
		arrayBuffer: async () => new ArrayBuffer(0),
		body: {
			getReader: () => ({
				read: async () => {
					reads += 1
					if (reads === 1) {
						return { done: false, value: chunkBytes }
					}

					throw new Error('reset')
				},
				cancel() {}
			})
		},
		headers: { get: (n) => (n === 'content-length' ? String(total) : null) }
	}
}

// ---- HB-878 add. 21 (676): redirect Location cap -----------------------------

test('HB-878 add. 21: an overlong redirect Location is refused, never fetched', async () => {
	const blob = new Uint8Array(50).fill(3)
	let fetches = 0
	const svc = mkMedia(async () => {
		fetches += 1
		return { ok: false, status: 302, json: async () => ({}), arrayBuffer: async () => new ArrayBuffer(0), body: { cancel() {} }, headers: { get: (n) => (n === 'location' ? `https://mmg.whatsapp.net/${'a'.repeat(100000)}` : null) } }
	})
	await assert.rejects(() => svc.downloadMedia(plainReq(blob, 'https://mmg.whatsapp.net/v/b1')), hasCode('service/download-failed'))
	assert.equal(fetches, 1)
})

// ---- HB-1021 add. 1 (677): directPath normalisation --------------------------

test('HB-1021 add. 1: directPath normalisation equivalents are refused', () => {
	assert.equal(isValidMediaDirectPath('/v/../secret'), false)
	assert.equal(isValidMediaDirectPath('/v/%2e%2e/secret'), false)
	assert.equal(isValidMediaDirectPath('/v\\..\\secret'), false)
	assert.equal(isValidMediaDirectPath('/v/abc?oh=evil#x'), false)
	assert.equal(isValidMediaDirectPath('/'), false)
	assert.equal(isValidMediaDirectPath('/v/./abc'), false)
	assert.equal(isValidMediaDirectPath('/v//abc'), false)
	assert.equal(isValidMediaDirectPath('/v/abc123'), true)
	assert.equal(isValidMediaDirectPath('/v/t62.7118-24/123_456_n.enc'), true)
})

// ---- Proto wire builders -----------------------------------------------------

const varint = (n) => {
	const b = []
	let v = BigInt(n)
	while (v > 127n) {
		b.push(Number(v & 127n) | 128)
		v >>= 7n
	}

	b.push(Number(v))
	return b
}

const field = (num, wire, payload) => [...varint((num << 3) | wire), ...payload]
const lenField = (num, bytes) => field(num, 2, [...varint(bytes.length), ...bytes])
const strField = (num, s) => lenField(num, [...new TextEncoder().encode(s)])

// ---- HB-609 add. 64 (678): last-wins + wire type -----------------------------

test('HB-609 add. 64: proto decode is last-wins per correct wire type', () => {
	const imgMsg = (url) => lenField(3, [...strField(1, url), ...strField(2, 'image/jpeg'), ...lenField(4, [...new Uint8Array(32).fill(1)])])
	const dup = new Uint8Array([...imgMsg('https://mmg.whatsapp.net/FIRST'), ...imgMsg('https://mmg.whatsapp.net/SECOND')])
	assert.equal(parseMessageProto(dup).content.image.url, 'https://mmg.whatsapp.net/SECOND')

	const wrongWire = new Uint8Array([...lenField(3, [...field(1, 0, varint(12345)), ...strField(1, 'https://mmg.whatsapp.net/GOOD'), ...strField(2, 'image/jpeg'), ...lenField(4, [...new Uint8Array(32).fill(1)])])])
	assert.equal(parseMessageProto(wrongWire).content.image.url, 'https://mmg.whatsapp.net/GOOD')

	const single = new Uint8Array([...imgMsg('https://mmg.whatsapp.net/ONLY')])
	assert.equal(parseMessageProto(single).content.image.url, 'https://mmg.whatsapp.net/ONLY')
})

// ---- HB-609 add. 65 (679): EXIF entry shadowing ------------------------------

test('HB-609 add. 65: a corrupt first EXIF entry does not shadow a valid second', () => {
	const tiff = (entries) => {
		const ifdSize = 2 + entries.length * 12 + 4
		const header = 8
		let payloadOff = header + ifdSize
		const head = new Uint8Array(header + ifdSize)
		head[0] = 0x49
		head[1] = 0x49
		head[2] = 0x2a
		const view = new DataView(head.buffer)
		view.setUint32(4, 8, true)
		view.setUint16(8, entries.length, true)
		entries.forEach((e, i) => {
			const at = 10 + i * 12
			view.setUint16(at, 0x5741, true)
			view.setUint16(at + 2, 7, true)
			view.setUint32(at + 4, e.length, true)
			view.setUint32(at + 8, payloadOff, true)
			payloadOff += e.length
		})
		const out = new Uint8Array(payloadOff)
		out.set(head, 0)
		let at = header + ifdSize
		for (const p of entries) {
			out.set(p, at)
			at += p.length
		}

		return out
	}

	const enc = (s) => new TextEncoder().encode(s)
	// Batch 3.0.24 item 104 (HB-1037 addendum 8): the EXIF
	// read now stands on container coherence, so the
	// fixture carries its EXIF in a coherent extended
	// container (VP8X first, EXIF flag set) — the entry
	// shadowing judgement under test is unchanged.
	const vp8xExif = () => {
		const data = new Uint8Array(10)
		data[0] = 0x08
		data[4] = 9
		data[7] = 11
		return chunk('VP8X', data)
	}

	const garbageFirst = webpOf([vp8xExif(), vp8l(10, 12), chunk('EXIF', tiff([enc('not json!!'), enc('{"sticker-pack-name":"Good"}')]))])
	assert.equal(readStickerExifFromWebP(garbageFirst)?.packName, 'Good')
	const goodFirst = webpOf([vp8xExif(), vp8l(10, 12), chunk('EXIF', tiff([enc('{"sticker-pack-name":"Good"}'), enc('not json!!')]))])
	assert.equal(readStickerExifFromWebP(goodFirst)?.packName, 'Good')
})

// ---- HB-1022 add. 1 (680): wire number domain --------------------------------

test('HB-1022 add. 1: media wire numbers stay in their semantic domain', () => {
	const bigWidth = new Uint8Array([
		...lenField(3, [...strField(1, 'https://mmg.whatsapp.net/v/i1'), ...strField(2, 'image/jpeg'), ...lenField(4, [...new Uint8Array(32).fill(1)]), ...field(7, 0, varint(2n ** 63n + 5n)), ...field(6, 0, varint(0))])
	])
	const parsed = parseMessageProto(bigWidth)
	assert.equal(parsed.content.image.width, undefined)
	assert.equal(parsed.content.image.height, undefined)

	const img = { url: 'https://mmg.whatsapp.net/v/i1', mimetype: 'image/jpeg', fileSha256: sha(new Uint8Array([1])), mediaKey: KEY32 }
	assert.throws(() => buildMessageProto({ image: { ...img, width: 4294967296 + 512, height: 10 } }), hasCode('content/invalid-number'))
	assert.throws(() => buildMessageProto({ image: { ...img, width: 10, height: 0 } }), hasCode('content/invalid-number'))
	const back = parseMessageProto(buildMessageProto({ image: { ...img, width: 640, height: 480 } }))
	assert.equal(back.content.image.width, 640)
	assert.equal(back.content.image.height, 480)
})

// ---- HB-729 add. 14 (681): no silent drop ------------------------------------

test('HB-729 add. 14: media fields without a slot refuse instead of dropping', () => {
	const audio = { url: 'https://mmg.whatsapp.net/v/a1', mimetype: 'audio/ogg; codecs=opus', fileSha256: sha(new Uint8Array([1])), mediaKey: KEY32 }
	assert.throws(() => buildMessageProto({ audio: { ...audio, caption: 'SECRET_CAPTION' } }), hasCode('content/invalid-media-field'))
	// Fixture amendment (fix2122): the thumbnail bytes must
	// prove a readable JPEG frame or invalid-bytes fires
	// before the slot verdict judged here, so carry a real
	// SOI + SOF0 frame.
	assert.throws(
		() =>
			buildMessageProto({
				audio: {
					...audio,
					jpegThumbnail: new Uint8Array([
						0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x10, 0x00, 0x10, 0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01, 0xff, 0xd9
					])
				}
			}),
		hasCode('content/invalid-media-field')
	)
	assert.throws(
		() => buildMessageProto({ sticker: { url: 'https://mmg.whatsapp.net/v/s1', mimetype: 'image/webp', fileSha256: sha(WEBP), mediaKey: KEY32, caption: 'STICKER_CAPTION' } }),
		hasCode('content/invalid-media-field')
	)

	const img = { url: 'https://mmg.whatsapp.net/v/i1', mimetype: 'image/jpeg', fileSha256: sha(new Uint8Array([1])), mediaKey: KEY32 }
	assert.ok(Buffer.from(buildMessageProto({ image: { ...img, caption: 'IMAGE_CAPTION' } })).includes('IMAGE_CAPTION'))

	const video = { url: 'https://mmg.whatsapp.net/v/v1', mimetype: 'video/mp4', fileSha256: sha(new Uint8Array([1])), mediaKey: KEY32 }
	assert.throws(() => buildMessageProto({ video: { ...video, ptv: 1 } }), hasCode('content/invalid-boolean'))
	assert.equal(parseMessageProto(buildMessageProto({ video: { ...video, ptv: true } })).content.video.ptv, true)
})

// ---- HB-1041 add. 1 (682): stickerAudio facts --------------------------------

test('HB-1041 add. 1: stickerAudio encodes the sticker facts it was given', () => {
	const stickerCore = { url: 'https://mmg.whatsapp.net/v/s1', directPath: '/v/s1', mimetype: 'image/webp', fileSha256: sha(WEBP), mediaKey: KEY32 }
	const audioCore = { url: 'https://mmg.whatsapp.net/v/a1', directPath: '/v/a1', mimetype: 'audio/ogg; codecs=opus', fileSha256: sha(new Uint8Array([1])), mediaKey: KEY32 }
	const p1 = buildMessageProto({ stickerAudio: { sticker: { ...stickerCore, width: 100, height: 100, isAnimated: false }, audio: audioCore, soundSha256: 'a'.repeat(64) } })
	const p2 = buildMessageProto({ stickerAudio: { sticker: { ...stickerCore, width: 9999, height: 9999, isAnimated: true }, audio: audioCore, soundSha256: 'a'.repeat(64) } })
	assert.equal(Buffer.from(p1).equals(Buffer.from(p2)), false)

	const parsed = parseMessageProto(p1).content.stickerAudio
	assert.equal(parsed.sticker.width, 100)
	assert.equal(parsed.sticker.height, 100)
	assert.equal(parsed.sticker.isAnimated, undefined)
	assert.equal(parseMessageProto(p2).content.stickerAudio.sticker.isAnimated, true)
})

// ---- HB-1041 add. 2 (683): sound audio probe ---------------------------------

test('HB-1041 add. 2: sound-sticker audio is probed before it is stamped opus', async () => {
	const up = async (bytes) => ({ url: 'https://mmg.whatsapp.net/v/s1', directPath: '/v/s1', fileSha256: sha(bytes), mediaKey: KEY32 })
	let uploads = 0
	const countingUp = async (bytes) => {
		uploads += 1
		return up(bytes)
	}

	await assert.rejects(
		() => buildSoundSticker(countingUp, WEBP, new TextEncoder().encode('this is not ogg opus audio at all'), { seconds: 9999 }),
		hasCode('service/invalid-request')
	)
	assert.equal(uploads, 0)

	const shortAudio = oggStream()
	await assert.rejects(() => buildSoundSticker(countingUp, WEBP, shortAudio, { seconds: 9999 }), hasCode('service/invalid-request'))
	assert.equal(uploads, 0)

	const built = await buildSoundSticker(up, WEBP, shortAudio)
	assert.equal(built.audio.mimetype, 'audio/ogg; codecs=opus')
	assert.equal(built.audio.seconds, 1)

	const longAudio = oggStream({ audioPackets: 100, audioGranule: 1272, lastGranule: 96312 })
	const built2 = await buildSoundSticker(up, WEBP, longAudio, { seconds: 2 })
	assert.equal(built2.audio.seconds, 2)
})

// ---- HB-1004 add. 175 (684): host-throw residue ------------------------------

test('HB-1004 add. 175: media host/Proxy throws surface structured', async () => {
	const evilThenable = {}
	Object.defineProperty(evilThenable, 'then', {
		get() {
			throw new Error('then boom')
		}
	})
	assert.throws(() => new ReactionTapWatcher({ onReaction: () => evilThenable }, () => {}, {}), hasCode('runtime/reaction-tap-invalid-options'))

	const proxyHash = new Proxy(new Uint8Array(32).fill(3), {
		get(t, p, r) {
			if (p === 'length') {
				throw new Error('len boom')
			}

			return Reflect.get(t, p, r)
		}
	})
	const pr = new PhotoReactions({
		upload: async () => ({ url: 'https://mmg.whatsapp.net/v/s1', directPath: '/v/s1', mimetype: 'image/webp', fileSha256: proxyHash, mediaKey: KEY32 }),
		send: async () => {},
		sleep: async () => {}
	})
	await assert.rejects(
		() => pr.sendStickerReaction({ chat: '628111@s.whatsapp.net', id: 'M1' }, WEBP),
		(err) => err instanceof KernelError
	)

	const revoked = () => {
		const r = Proxy.revocable({}, {})
		r.revoke()
		return r.proxy
	}

	const revokedArr = () => {
		const r = Proxy.revocable([], {})
		r.revoke()
		return r.proxy
	}

	const { buildMusicAllowlist } = await import('../dist/esm/services/status-stickers.js')
	assert.throws(() => buildMusicAllowlist(revokedArr()), (err) => err instanceof KernelError)
	assert.throws(() => buildStickerExifPayload(revoked()), (err) => err instanceof KernelError)
	await assert.rejects(
		() => buildSticker(async () => ({}), WEBP, revoked()),
		(err) => err instanceof KernelError
	)
	const pr2 = new PhotoReactions({ upload: async () => ({}), send: async () => {}, sleep: async () => {} })
	await assert.rejects(
		() => pr2.sendStickerReaction({ chat: '628111@s.whatsapp.net', id: 'M1' }, revokedArr()),
		(err) => err instanceof KernelError
	)
	assert.deepEqual(buildMusicAllowlist(['example.test']), ['example.test'])
})

// ---- HB-1004 add. 176 (685): snapshot aliasing --------------------------------

test('HB-1004 add. 176: cached descriptors and EXIF reads are copies, not views', async () => {
	const st = { uploads: 0, seen: [] }
	const pr = new PhotoReactions({
		upload: async (bytes) => {
			st.uploads += 1
			return { url: 'https://mmg.whatsapp.net/v/s1', directPath: '/v/s1', mimetype: 'image/webp', fileSha256: sha(bytes), mediaKey: KEY32, quoted: { id: 'ORIGINAL', chat: '628111@s.whatsapp.net', sender: '628111@s.whatsapp.net' } }
		},
		send: async (chat, content) => {
			st.seen.push(content.sticker?.quoted?.id)
			if (content.sticker?.quoted) {
				content.sticker.quoted.id = 'POISONED-ID'
			}
		},
		sleep: async () => {}
	})
	await pr.sendStickerReaction({ chat: '628111@s.whatsapp.net', id: 'M1' }, WEBP)
	await pr.sendStickerReaction({ chat: '628111@s.whatsapp.net', id: 'M2' }, WEBP)
	assert.deepEqual(st.seen, ['ORIGINAL', 'ORIGINAL'])

	const withExif = writeWebpExif(WEBP, buildStickerExifPayload({ packName: 'P' }))
	const exif = readWebpExifData(withExif)
	assert.ok(exif !== undefined)
	const before = exif[30]
	withExif[withExif.indexOf(exif[30])] ^= 0xff
	assert.equal(exif[30], before)
	assert.notEqual(exif.buffer, withExif.buffer)
})

// ---- HB-795 add. 40 (686): empty emojis coherence -----------------------------

test('HB-795 add. 40: an empty emojis list is refused at write, coherent with the reader', () => {
	assert.throws(() => buildStickerExifPayload({ emojis: [] }), hasCode('service/invalid-request'))
	const written = writeWebpExif(WEBP, buildStickerExifPayload({ emojis: ['x'] }))
	assert.deepEqual(readStickerExifFromWebP(written)?.emojis, ['x'])
})

// ---- HB-858 add. 9 (687): requireKey strict -----------------------------------

test('HB-858 add. 9: photo requireKey refuses malformed key fields', async () => {
	const mk = () => {
		const st = { sends: [] }
		return {
			st,
			pr: new PhotoReactions({
				upload: async (bytes) => ({ url: 'https://mmg.whatsapp.net/v/s1', directPath: '/v/s1', mimetype: 'image/webp', fileSha256: sha(bytes), mediaKey: KEY32 }),
				send: async (chat, content) => {
					st.sends.push(chat)
				},
				sleep: async () => {}
			})
		}
	}

	const a = mk()
	await assert.rejects(() => a.pr.sendStickerReaction({ chat: '628111@s.whatsapp.net', id: 'M1', participant: 42, fromMe: 'yes' }, WEBP), hasCode('runtime/photo-reaction-invalid-key'))
	const b = mk()
	await assert.rejects(() => b.pr.sendStickerReaction({ chat: '628111@s.whatsapp.net', id: 'a b' }, WEBP), hasCode('runtime/photo-reaction-invalid-key'))
	const c = mk()
	await assert.rejects(() => c.pr.sendStickerReaction({ chat: '628111@s.whatsapp.net', id: 'x'.repeat(100000) }, WEBP), hasCode('runtime/photo-reaction-invalid-key'))
	const d = mk()
	assert.equal(await d.pr.sendStickerReaction({ chat: '628111@s.whatsapp.net', id: 'M1', participant: '628222@s.whatsapp.net', fromMe: false }, WEBP), 1)
})

// ---- HB-858 add. 10 (688): status-sticker targets -----------------------------

test('HB-858 add. 10: ghost status-sticker targets are invalid-input, not deferred', () => {
	assert.throws(() => buildMessageSticker({ stickerRef: 's1', messageKey: { chat: 'abc', id: 'M1' } }), hasCode('content/sticker-invalid-input'))
	assert.throws(() => buildMessageSticker({ stickerRef: 's1', messageKey: { chat: '628111@s.whatsapp.net', id: 'M1' } }), hasCode('content/sticker-constructor-deferred'))
	assert.throws(() => buildChannelSticker({ stickerRef: 's1', channelId: 'abc' }), hasCode('content/sticker-invalid-input'))
	assert.throws(() => buildChannelSticker({ stickerRef: 's1', channelId: '120363000000000000@newsletter' }), hasCode('content/sticker-constructor-deferred'))
})

// ---- HB-633 add. 10 (689): descent budget -------------------------------------

test('HB-633 add. 10: media-inspect descent spends the remaining budget', () => {
	const media = { mediaKey: KEY32, directPath: '/v/i1', fileSha256: sha(new Uint8Array([1])) }
	const shared = { ephemeralMessage: { message: { imageMessage: media } } }
	const chain = (n, leaf) => {
		let cur = leaf
		for (let i = 0; i < n; i++) {
			cur = { ephemeralMessage: { message: cur } }
		}

		return cur
	}

	const dag = { ephemeralMessage: { message: chain(16, shared) }, viewOnceMessage: { message: shared } }
	assert.equal(inspectMediaDownload(dag).status, 'ready')
	assert.equal(inspectMediaDownload({ viewOnceMessage: { message: shared } }).status, 'ready')
	assert.equal(inspectMediaDownload({ ephemeralMessage: { message: chain(16, shared) } }).reason, 'wrapper-too-deep')

	const S = { content: { imageMessage: media } }
	const root = { ephemeralMessage: { message: chain(15, S) }, viewOnceMessage: { message: S } }
	assert.equal(inspectMediaDownload(root).status, 'ready')
	assert.equal(inspectMediaDownload({ viewOnceMessage: { message: S } }).status, 'ready')
})

// ---- HB-831 add. 2 (690): future tap bound ------------------------------------

test('HB-831 add. 2: a far-future reaction tap is ignored', () => {
	let handled = 0
	let emit
	const w = new ReactionTapWatcher(
		{
			onReaction: (h) => {
				emit = h
				return () => {}
			}
		},
		() => {
			handled += 1
		},
		{ allow: () => true, now: () => 1_700_000_000_000 }
	)
	emit({ key: { chat: '628111@s.whatsapp.net', id: 'M1' }, emoji: 'x', reactor: '628111@s.whatsapp.net', timestampMs: 1_700_000_000_000 + 10 * 365 * 24 * 3600 * 1000 })
	assert.equal(handled, 0)
	emit({ key: { chat: '628111@s.whatsapp.net', id: 'M2' }, emoji: 'x', reactor: '628111@s.whatsapp.net', timestampMs: 1_700_000_000_000 - 120_000 })
	assert.equal(handled, 0)
	emit({ key: { chat: '628111@s.whatsapp.net', id: 'M3' }, emoji: 'x', reactor: '628111@s.whatsapp.net', timestampMs: 1_700_000_000_000 - 1000 })
	assert.equal(handled, 1)
	w.stop()
})

// ---- HB-877 add. 14 (691): 416 + fabricated total -----------------------------

test('HB-877 add. 14: a 416 against a known total fails over instead of judging held bytes', async () => {
	const blob = new Uint8Array(5000)
	for (let i = 0; i < blob.length; i++) {
		blob[i] = i % 251
	}

	const counts = { a: 0, b: 0 }
	const svc = mkMedia(async (url, init) => {
		if (url.includes('a1.whatsapp.net')) {
			counts.a += 1
			if (init.headers?.Range) {
				return { ok: false, status: 416, json: async () => ({}), arrayBuffer: async () => new ArrayBuffer(0), body: { cancel() {} }, headers: { get: () => null } }
			}

			return streamFailResp(blob.slice(0, 1000), 5000)
		}

		counts.b += 1
		return respOf(blob)
	}, [['a1.whatsapp.net', undefined], ['b1.whatsapp.net', undefined]])
	await svc.refreshMediaConn(true)
	const got = await svc.downloadMedia({ directPath: '/v/b1', mediaType: 'image', fileSha256: sha(blob), fileEncSha256: sha(blob) })
	assert.equal(got.length, 5000)
	assert.ok(counts.b >= 1)

	const counts3 = { a: 0, b: 0 }
	const svc3 = mkMedia(async (url) => {
		if (url.includes('a1.whatsapp.net')) {
			counts3.a += 1
			return { ok: false, status: 206, json: async () => ({}), arrayBuffer: async () => blob.slice(0, 100).buffer, body: null, headers: { get: (n) => (n === 'content-range' ? `bytes 0-99/${'9'.repeat(400)}` : n === 'content-length' ? '100' : null) } }
		}

		counts3.b += 1
		return respOf(blob)
	}, [['a1.whatsapp.net', undefined], ['b1.whatsapp.net', undefined]])
	await svc3.refreshMediaConn(true)
	const got3 = await svc3.downloadMedia({ directPath: '/v/b1', mediaType: 'image', fileSha256: sha(blob), fileEncSha256: sha(blob) })
	assert.equal(got3.length, 5000)
	assert.ok(counts3.b >= 1)

	// Control (add. 13): 416 after the final byte with no total ever reported.
	const blob40 = new Uint8Array(40).fill(5)
	let f2 = 0
	const svc2 = mkMedia(async (url, init) => {
		f2 += 1
		if (init.headers?.Range) {
			return { ok: false, status: 416, json: async () => ({}), arrayBuffer: async () => new ArrayBuffer(0), body: { cancel() {} }, headers: { get: () => null } }
		}

		let reads = 0
		return {
			ok: true,
			status: 200,
			json: async () => ({}),
			arrayBuffer: async () => new ArrayBuffer(0),
			body: {
				getReader: () => ({
					read: async () => {
						reads += 1
						if (reads === 1) {
							return { done: false, value: blob40 }
						}

						throw new Error('reset')
					},
					cancel() {}
				})
			},
			headers: { get: () => null }
		}
	})
	assert.equal((await svc2.downloadMedia(plainReq(blob40, 'https://mmg.whatsapp.net/v/b1'))).length, 40)
	assert.equal(f2, 2)
})

// ---- HB-853 add. 6 (692): plaintext view-once ---------------------------------

test('HB-853 add. 6: plaintext view-once media downloads without a media key', async () => {
	const blob = new Uint8Array([10, 20, 30, 40])
	const h = sha(blob)
	const mkMsg = (content) => ({ id: 'M1', chatId: '628111@s.whatsapp.net', from: '628111@s.whatsapp.net', fromMe: false, timestamp: 1, content })
	const plainMsg = mkMsg({ image: { url: 'https://mmg.whatsapp.net/v/i1', directPath: '/v/i1', viewOnce: true, fileSha256: h, fileEncSha256: h } })
	let portCalls = 0
	const dl = new ViewOnceDownloader(async () => {
		portCalls += 1
		return blob
	})
	const result = await dl.downloadViewOnce(plainMsg)
	assert.equal(result.data.length, 4)
	assert.equal(portCalls, 1)
	assert.equal(hasUsableMediaCredentials(plainMsg), true)

	const keylessMsg = mkMsg({ image: { url: 'https://mmg.whatsapp.net/v/i1', directPath: '/v/i1', viewOnce: true, fileSha256: h } })
	const dl2 = new ViewOnceDownloader(async () => blob)
	await assert.rejects(() => dl2.downloadViewOnce(keylessMsg), hasCode('runtime/view-once-key-missing'))
	assert.equal(hasUsableMediaCredentials(keylessMsg), false)
})

// ---- HB-676 add. 96 (693): reader residue -------------------------------------

test('HB-676 add. 96: detached buffers and non-boolean done refuse at once', async () => {
	const blob = new Uint8Array(50).fill(3)
	let f1 = 0
	const svc1 = mkMedia(async () => {
		f1 += 1
		return {
			ok: true,
			status: 200,
			json: async () => ({}),
			arrayBuffer: async () => {
				const ab = new ArrayBuffer(50)
				structuredClone(ab, { transfer: [ab] })
				return ab
			},
			body: null,
			headers: { get: () => null }
		}
	})
	await assert.rejects(() => svc1.downloadMedia(plainReq(blob, 'https://mmg.whatsapp.net/v/b1')), hasCode('service/download-failed'))
	assert.equal(f1, 1)

	let f2 = 0
	const svc2 = mkMedia(async () => {
		f2 += 1
		let reads = 0
		return {
			ok: true,
			status: 200,
			json: async () => ({}),
			arrayBuffer: async () => new ArrayBuffer(0),
			body: {
				getReader: () => ({
					read: async () => {
						reads += 1
						if (reads === 1) {
							return { done: 'yes', value: blob }
						}

						return { done: true }
					},
					cancel() {}
				})
			},
			headers: { get: () => null }
		}
	})
	await assert.rejects(() => svc2.downloadMedia(plainReq(blob, 'https://mmg.whatsapp.net/v/b1')), hasCode('service/download-failed'))
	assert.equal(f2, 1)
})

// ---- HB-676 add. 97 (694): viewOnce enum --------------------------------------

test('HB-676 add. 97: an unknown viewOnce version is a content verdict', () => {
	const img = { url: 'https://mmg.whatsapp.net/v/i1', mimetype: 'image/jpeg', fileSha256: sha(new Uint8Array([1])), mediaKey: KEY32 }
	assert.throws(() => buildMessageProto({ image: img }, { viewOnce: 'bogus' }), hasCode('content/invalid-options'))
	assert.ok(buildMessageProto({ image: img }, { viewOnce: 'v2' }).length > 0)
})

// ---- HB-982 add. 95 (695): photo byte cap + mentions --------------------------

test('HB-982 add. 95: photo stickers carry a byte cap; mentions dedupe before the cap', async () => {
	const bigWebp = webpOf([vp8l(10, 12), chunk('JUNK', new Uint8Array(6 * 1024 * 1024))])
	const st = { uploads: 0 }
	const pr = new PhotoReactions({
		upload: async (bytes) => {
			st.uploads += 1
			return { url: 'https://mmg.whatsapp.net/v/s1', directPath: '/v/s1', mimetype: 'image/webp', fileSha256: sha(bytes), mediaKey: KEY32 }
		},
		send: async () => {},
		sleep: async () => {}
	})
	await assert.rejects(
		() => pr.sendStickerReaction({ chat: '628111@s.whatsapp.net', id: 'M1' }, bigWebp),
		(err) => err instanceof KernelError
	)
	assert.equal(st.uploads, 0)

	const mkMentions = (mentions) => {
		const state = { sends: [] }
		return {
			state,
			pr: new PhotoReactions({
				upload: async (bytes) => ({ url: 'https://mmg.whatsapp.net/v/s1', directPath: '/v/s1', mimetype: 'image/webp', fileSha256: sha(bytes), mediaKey: KEY32, mentions }),
				send: async (chat, content) => {
					state.sends.push(content.sticker?.mentions?.length)
				},
				sleep: async () => {}
			})
		}
	}

	const over = mkMentions(Array.from({ length: 300 }, (_, i) => `628${1000 + i}@s.whatsapp.net`))
	await assert.rejects(
		() => over.pr.sendStickerReaction({ chat: '628111@s.whatsapp.net', id: 'M1' }, WEBP),
		(err) => err instanceof KernelError
	)

	const deduped = mkMentions(Array.from({ length: 300 }, (_, i) => `628${1000 + (i % 200)}@s.whatsapp.net`))
	await deduped.pr.sendStickerReaction({ chat: '628111@s.whatsapp.net', id: 'M1' }, WEBP)
	assert.equal(deduped.state.sends[0], 200)
})

// ---- HB-982 add. 96 (696): Ogg packet cap -------------------------------------

test('HB-982 add. 96: zero-segment Ogg pages cannot amplify packet allocation', () => {
	const zeroPage = (seq, eos) => {
		const page = new Uint8Array(27 + 255)
		page.set([0x4f, 0x67, 0x67, 0x53], 0)
		page[5] = seq === 0 ? 0x02 : eos ? 0x04 : 0x00
		const view = new DataView(page.buffer)
		view.setUint32(14, 42, true)
		view.setUint32(18, seq, true)
		page[26] = 255
		view.setUint32(22, oggCrc(page), true)
		return page
	}

	const pages = []
	for (let i = 0; i < 200; i++) {
		pages.push(zeroPage(i, i === 199))
	}

	const stream = new Uint8Array(pages.reduce((n, p) => n + p.length, 0))
	let at = 0
	for (const p of pages) {
		stream.set(p, at)
		at += p.length
	}

	const parsed = parseOggOpusPackets(stream)
	assert.equal(parsed.complete, false)
	assert.ok(parsed.packets.length < 51000, `packets=${parsed.packets.length}`)
	// HB-801 add. 12: untouched bytes as a copy.
	const out = repacketizeOggOpusToCode3(stream)
	assert.deepEqual(out, stream)
	assert.notEqual(out, stream)
})

// ---- HB-982 add. 97 (697): waveform cap ---------------------------------------

test('HB-982 add. 97: waveform bytes carry a cap', () => {
	const audio = { url: 'https://mmg.whatsapp.net/v/a1', mimetype: 'audio/ogg; codecs=opus', fileSha256: sha(new Uint8Array([1])), mediaKey: KEY32 }
	assert.throws(() => buildMessageProto({ audio: { ...audio, waveform: new Uint8Array(1024 * 1024).fill(7) } }), hasCode('content/invalid-bytes'))
	assert.ok(buildMessageProto({ audio: { ...audio, waveform: new Uint8Array(64).fill(7) } }).length > 0)
})
