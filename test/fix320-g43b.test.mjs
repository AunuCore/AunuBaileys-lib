// fix320-g43b.test.mjs — batch 3.0.20 group G43b (run-2747,
// focus 5 media upload/download) regressions:
//
//   HB-974 addendum 28 (item 614): a sticker/sound descriptor
//   on a custom host with a directPath passed the builder
//   guard and only failed in the proto encoder, after the
//   upload had landed.
//   HB-957 addendum 2 (item 615): a descriptor fileSha256 was
//   never verified against the uploaded bytes, so a proto
//   could carry another blob's hash and PhotoReactions
//   cached the wrong hash for 6 hours.
//   HB-1037 addendum 2 (item 616): WebP container validation
//   stopped at the first image chunk — a VP8X after the image
//   or a short VP8X was ignored, a trailing overrun passed
//   the no-pack build, and PhotoReactions accepted a bare
//   12-byte header.
//   HB-858 addendum 4 (item 617): PhotoReactions accepted a
//   ghost chat (no digit-domain binding, no length cap, an
//   incomplete control set) and uploaded before sending.
//   HB-723 addendum 4 (item 618): the mediaretry emit named
//   the member as chat on the direct group form, and a ghost
//   `from` shadowed a valid group `to`.
//   HB-1004 addendum 171 (item 619): host/Proxy reads escaped
//   raw on media surfaces — shadow-length EXIF, a BigInt EXIF
//   document, a Proxy music allowlist, a Proxy isWebp view,
//   and a throwing watcher event getter.
//
// Trials mirror the run-2747 hunt probe facets and fail without
// their fix; controls pin the behaviour that must not change.
// Fully offline against fake ports and buses.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/bus.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { KernelError } from '../dist/esm/kernel/errors.js'
import { EngineSignalProvider } from '../dist/esm/signal/index.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'
import { PhotoReactions, ReactionTapWatcher, isWebp } from '../dist/esm/services/photo-reactions.js'
import { buildSoundSticker } from '../dist/esm/services/sound-sticker.js'
import { buildMusicAllowlist } from '../dist/esm/services/status-stickers.js'
import { buildSticker, inspectStickerWebp } from '../dist/esm/services/sticker.js'
import { buildExifChunkData, buildStickerExifPayload, readWebpExifData, webpCanvasSize, writeWebpExif } from '../dist/esm/services/sticker-exif.js'

const sha = (bytes) => new Uint8Array(createHash('sha256').update(bytes).digest())
const KEY32 = new Uint8Array(32).fill(7)
const CHAT = '628111@s.whatsapp.net'
const GROUP = '123@g.us'

const hasCode = (code) => (err) => err instanceof KernelError && err.code === code
const isInvalidRequest = hasCode('service/invalid-request')

// ---- WebP crafting (mirrors the hunt probe) ---------------------------------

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
const vp8l = (w, h) => {
	const bits = (w - 1) | ((h - 1) << 14)
	const data = new Uint8Array(15)
	data[0] = 0x2f
	new DataView(data.buffer).setUint32(1, bits >>> 0, true)
	return chunk('VP8L', data)
}
const vp8x = (w, h, flags = 0) => {
	const data = new Uint8Array(10)
	data[0] = flags
	data[4] = (w - 1) & 0xff
	data[5] = ((w - 1) >> 8) & 0xff
	data[6] = ((w - 1) >> 16) & 0xff
	data[7] = (h - 1) & 0xff
	data[8] = ((h - 1) >> 8) & 0xff
	data[9] = ((h - 1) >> 16) & 0xff
	return chunk('VP8X', data)
}
const WEBP = webpOf([vp8l(10, 12)])
// HB-1041 addendum 2 (G50): sound-sticker audio is probed as
// Ogg/Opus before upload, so the fixture audio is a real
// minimal stream instead of three garbage bytes.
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
const oggPage = (headerType, granule, seq, packet) => {
	const page = new Uint8Array(28 + packet.length)
	page.set([0x4f, 0x67, 0x67, 0x53], 0)
	page[5] = headerType
	const view = new DataView(page.buffer)
	view.setBigUint64(6, BigInt(granule), true)
	view.setUint32(14, 42, true)
	view.setUint32(18, seq, true)
	page[26] = 1
	page[27] = packet.length
	page.set(packet, 28)
	view.setUint32(22, oggCrc(page), true)
	return page
}
const opusHead = () => {
	const head = new Uint8Array(19)
	head.set([...'OpusHead'].map((c) => c.charCodeAt(0)), 0)
	head[8] = 1
	head[9] = 1
	new DataView(head.buffer).setUint32(12, 48000, true)
	return head
}
const opusTags = () => {
	const tags = new Uint8Array(16)
	tags.set([...'OpusTags'].map((c) => c.charCodeAt(0)), 0)
	return tags
}
const AUDIO = new Uint8Array([
	...oggPage(0x02, 0, 0, opusHead()),
	...oggPage(0x00, 0, 1, opusTags()),
	...oggPage(0x00, 960, 2, new Uint8Array([8, 1, 2, 3])),
	...oggPage(0x04, 1920, 3, new Uint8Array([8, 2, 3, 4]))
])

const goodDesc = (bytes) => ({ url: 'https://mmg.whatsapp.net/v/s1', directPath: '/v/s1', fileSha256: sha(bytes), mediaKey: KEY32 })

const mkPhoto = (over = {}) => {
	const state = { uploads: 0, sends: [] }
	const pr = new PhotoReactions({
		upload:
			over.upload ??
			(async (bytes) => {
				state.uploads += 1
				return { url: 'https://mmg.whatsapp.net/v/s1', directPath: '/v/s1', mimetype: 'image/webp', fileSha256: sha(bytes), mediaKey: KEY32 }
			}),
		send:
			over.send ??
			(async (chat, content) => {
				state.sends.push({ chat, hash: content.sticker?.fileSha256 })
			}),
		sleep: async () => {}
	})
	return { pr, state }
}

// ---- HB-974 addendum 28: descriptor host binding ------------------------------

test('HB-974 addendum 28: a custom-host descriptor is refused by the builder guard, not the encoder (fix320-sticker-descriptor-host-binding)', async () => {
	let uploads = 0
	const customUpload = async (bytes) => {
		uploads += 1
		return { url: 'https://media.example.test/v/s1', directPath: '/v/s1', fileSha256: sha(bytes), mediaKey: KEY32 }
	}
	// The descriptor pairs a custom host with a directPath and the
	// caller named no extra hosts: the guard must give the sticker
	// verdict itself instead of waving it through to a content/*
	// encoder failure after the upload.
	await assert.rejects(() => buildSticker(customUpload, WEBP), isInvalidRequest)
	assert.equal(uploads, 1)

	// The sound surface mirrors the binding on both descriptors.
	let soundUploads = 0
	const soundCustom = async (bytes) => {
		soundUploads += 1
		return { url: 'https://media.example.test/v/s1', directPath: '/v/s1', fileSha256: sha(bytes), mediaKey: KEY32 }
	}
	await assert.rejects(() => buildSoundSticker(soundCustom, WEBP, AUDIO), isInvalidRequest)
	assert.equal(soundUploads, 2)

	// Controls: the same custom host builds when the caller names
	// it, and an allowlisted host builds with no explicit list.
	const allowed = await buildSticker(customUpload, WEBP, undefined, { allowedUploadHosts: ['media.example.test'] })
	assert.ok(allowed.protoBytes.length > 0)
	const plain = await buildSticker(async (bytes) => goodDesc(bytes), WEBP)
	assert.ok(plain.protoBytes.length > 0)
})

// ---- HB-957 addendum 2: descriptor fileSha256 verification -------------------

test('HB-957 addendum 2: a descriptor fileSha256 that disagrees with the uploaded bytes is refused (fix320-descriptor-filesha256-verify)', async () => {
	const wrongHash = sha(new Uint8Array([42]))
	const wrongUpload = async () => ({ url: 'https://mmg.whatsapp.net/v/s1', directPath: '/v/s1', fileSha256: wrongHash, mediaKey: KEY32 })
	await assert.rejects(() => buildSticker(wrongUpload, WEBP), isInvalidRequest)

	// The sound surface verifies each descriptor against its own
	// bytes: a wrong audio hash is refused even when the sticker
	// descriptor is honest.
	const wrongSound = async (bytes, type) => ({
		url: 'https://mmg.whatsapp.net/v/s1',
		directPath: '/v/s1',
		fileSha256: type === 'sticker' ? sha(bytes) : wrongHash,
		mediaKey: KEY32
	})
	await assert.rejects(() => buildSoundSticker(wrongSound, WEBP, AUDIO), isInvalidRequest)

	// PhotoReactions must refuse before the descriptor can enter
	// the 6-hour cache: nothing is sent and a retry uploads again.
	const { pr, state } = mkPhoto({
		upload: async () => {
			state.uploads += 1
			return { url: 'https://mmg.whatsapp.net/v/s1', directPath: '/v/s1', mimetype: 'image/webp', fileSha256: wrongHash, mediaKey: KEY32 }
		}
	})
	await assert.rejects(() => pr.sendStickerReaction({ chat: CHAT, id: 'M1' }, WEBP), hasCode('runtime/photo-reaction-invalid-upload'))
	await assert.rejects(() => pr.sendStickerReaction({ chat: CHAT, id: 'M2' }, WEBP), hasCode('runtime/photo-reaction-invalid-upload'))
	assert.equal(state.uploads, 2, 'a wrong-hash descriptor must never be cached')
	assert.equal(state.sends.length, 0)

	// Controls: honest hashes build and send, stamped verbatim.
	const built = await buildSticker(async (bytes) => goodDesc(bytes), WEBP)
	assert.deepEqual(built.sticker.fileSha256, sha(WEBP))
	const { pr: okPr, state: okState } = mkPhoto()
	assert.equal(await okPr.sendStickerReaction({ chat: CHAT, id: 'M1' }, WEBP), 1)
	assert.deepEqual(okState.sends[0].hash, sha(WEBP))
})

// ---- HB-1037 addendum 2: WebP container validation ----------------------------

test('HB-1037 addendum 2: the canvas walk validates the whole WebP container (fix320-webp-container-validation)', async () => {
	// A VP8X after the image claiming a different canvas is a
	// contradiction wherever it sits.
	const afterImage = webpOf([vp8l(10, 12), vp8x(99, 99)])
	assert.equal(webpCanvasSize(afterImage), undefined)
	assert.throws(() => writeWebpExif(afterImage, buildStickerExifPayload({ packName: 'P' })), isInvalidRequest)

	// A VP8X shorter than its 10-byte form is malformed, not an
	// absent claim.
	const shortVp8x = webpOf([chunk('VP8X', new Uint8Array([0, 0])), vp8l(10, 12)])
	assert.equal(webpCanvasSize(shortVp8x), undefined)
	assert.throws(() => inspectStickerWebp(shortVp8x), isInvalidRequest)

	// A chunk overrun after the image is malformed on every
	// path: the no-pack build refuses before any upload.
	const overrun = new Uint8Array(12)
	overrun.set([...'JUNK'].map((c) => c.charCodeAt(0)), 0)
	new DataView(overrun.buffer).setUint32(4, 9999, true)
	const trailing = webpOf([vp8l(10, 12), overrun])
	assert.equal(webpCanvasSize(trailing), undefined)
	let uploads = 0
	const upFn = async (bytes) => {
		uploads += 1
		return goodDesc(bytes)
	}
	await assert.rejects(() => buildSticker(upFn, trailing), isInvalidRequest)
	assert.equal(uploads, 0, 'a malformed container must not reach the upload port')

	// A bare 12-byte RIFF/WEBP header carries no image chunk:
	// PhotoReactions must not upload or send it.
	const headerOnly = webpOf([])
	assert.equal(isWebp(headerOnly), false)
	const { pr, state } = mkPhoto()
	await assert.rejects(
		() => pr.sendStickerReaction({ chat: CHAT, id: 'M1' }, headerOnly),
		hasCode('runtime/photo-reaction-conversion-unavailable')
	)
	assert.equal(state.uploads, 0)
	assert.equal(state.sends.length, 0)

	// Controls: the plain image and a VP8X-first mismatch
	// (already refused). HB-1037 addendum 7 (batch 3.0.23
	// item 73) amended the third control: a VP8X after the
	// image is out of order even when it agrees with the
	// canvas, so the analysis is now undefined.
	assert.deepEqual(webpCanvasSize(WEBP), { width: 10, height: 12 })
	assert.equal(isWebp(WEBP), true)
	assert.equal(webpCanvasSize(webpOf([vp8x(99, 99), vp8l(10, 12)])), undefined)
	assert.equal(webpCanvasSize(webpOf([vp8l(10, 12), vp8x(10, 12)])), undefined)
	assert.deepEqual(inspectStickerWebp(WEBP), { width: 10, height: 12, isAnimated: false })
})

// ---- HB-858 addendum 4: PhotoReactions target binding -------------------------

test('HB-858 addendum 4: PhotoReactions binds the target chat before any upload (fix320-photo-reactions-target-binding)', async () => {
	const invalidKey = hasCode('runtime/photo-reaction-invalid-key')
	for (const chat of ['abc', `${CHAT}\u202e`, `${'6'.repeat(300)}@s.whatsapp.net`, '628111\u0085@s.whatsapp.net', 'xyz@s.whatsapp.net']) {
		const { pr, state } = mkPhoto()
		await assert.rejects(() => pr.sendStickerReaction({ chat, id: 'M1' }, WEBP), invalidKey)
		assert.equal(state.uploads, 0, `no upload may depart for ghost chat ${JSON.stringify(chat)}`)
		assert.equal(state.sends.length, 0)
	}

	// Controls: recorded chat domains still send — a user chat, a
	// group, and the named broadcast.
	for (const chat of [CHAT, GROUP, 'status@broadcast']) {
		const { pr, state } = mkPhoto()
		assert.equal(await pr.sendStickerReaction({ chat, id: 'M1' }, WEBP), 1)
		assert.equal(state.sends[0].chat, chat)
	}
})

// ---- HB-723 addendum 4: mediaretry group chat derivation ----------------------

test('HB-723 addendum 4: mediaretry names the group chat on the direct form and past a ghost from (fix320-mediaretry-group-chat-derivation)', async () => {
	class FakeMsgPort {
		constructor() {
			this.signal = new EngineSignalProvider()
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
			for (const handler of [...(this.handlers.get(node.tag) ?? [])]) {
				handler(node)
			}
		}
	}
	const port = new FakeMsgPort()
	const bus = new TypedBus()
	const updates = []
	bus.on('messages.media-update', (event) => updates.push(event))
	const svc = new MessagesService(port, bus, { store: new MemoryMessageStore(), sleep: async () => {} })
	svc.start()
	const rmr = [{ tag: 'rmr', attrs: {}, content: new Uint8Array([1]) }]
	const injectMR = async (attrs) => {
		updates.length = 0
		port.inject({ tag: 'receipt', attrs: { id: 'M1', type: 'mediaretry', ...attrs }, content: rmr })
		await new Promise((resolve) => setTimeout(resolve, 30))
		return updates.flatMap((event) => event.updates)
	}

	// Direct group form: `to` is the group, `from` the member —
	// the update must name the group chat, not the member.
	const direct = await injectMR({ from: CHAT, to: GROUP, participant: CHAT })
	assert.equal(direct.length, 1)
	assert.equal(direct[0].chatId, GROUP)
	assert.equal(direct[0].participant, CHAT)

	// A ghost `from` must not shadow the valid group in `to`.
	const ghost = await injectMR({ from: 'xyz@s.whatsapp.net', to: GROUP, participant: CHAT })
	assert.equal(ghost.length, 1)
	assert.equal(ghost[0].chatId, GROUP)

	// Controls: the server form and a plain 1:1 retry keep
	// naming their chat.
	const server = await injectMR({ from: GROUP, participant: CHAT })
	assert.equal(server[0].chatId, GROUP)
	const directChat = await injectMR({ from: CHAT })
	assert.equal(directChat[0].chatId, CHAT)
	svc.dispose()
})

// ---- HB-1004 addendum 171: media host-read guards -----------------------------

test('HB-1004 addendum 171: media host reads answer structurally, never raw (fix320-media-host-read-guards)', () => {
	// A shadowed EXIF length claim must not size the output:
	// the intrinsic bytes are written whole.
	const shadowExif = new Uint8Array(100).fill(1)
	Object.defineProperty(shadowExif, 'length', { value: 10 })
	const stamped = writeWebpExif(WEBP, shadowExif)
	assert.equal(readWebpExifData(stamped)?.length, 100)

	// A document JSON cannot serialise (BigInt, circular) is a
	// structured refusal, not the raw TypeError.
	assert.throws(() => buildExifChunkData({ a: 1n }), isInvalidRequest)
	const circular = {}
	circular.self = circular
	assert.throws(() => buildExifChunkData(circular), isInvalidRequest)
	assert.ok(buildStickerExifPayload({ packName: 'P' }).length > 0)

	// A Proxy allowlist whose length read throws takes the
	// allowlist verdict.
	const proxyHosts = new Proxy(['a.test'], {
		get(target, prop) {
			if (prop === 'length') {
				throw new Error('len boom')
			}
			return Reflect.get(target, prop)
		}
	})
	assert.throws(() => buildMusicAllowlist(proxyHosts), hasCode('content/music-invalid-allowlist'))
	assert.deepEqual(buildMusicAllowlist(['a.test']), ['a.test'])

	// isWebp keeps its never-throws contract over a Proxy view.
	const proxyView = new Proxy(new Uint8Array(12), {
		get(target, prop) {
			if (prop === 'length') {
				throw new Error('view boom')
			}
			return Reflect.get(target, prop)
		}
	})
	assert.equal(isWebp(proxyView), false)
	assert.equal(isWebp(WEBP), true)

	// A watcher event whose field getters throw is dropped,
	// never thrown back into the event source.
	let handlerFn
	let handled = 0
	const watcher = new ReactionTapWatcher(
		{
			onReaction: (handler) => {
				handlerFn = handler
				return () => {}
			}
		},
		() => {
			handled += 1
		},
		{ allow: () => true }
	)
	const evilTs = {
		key: { chat: CHAT, id: 'M1' },
		emoji: 'x',
		reactor: CHAT,
		get timestampMs() {
			throw new Error('ts boom')
		}
	}
	handlerFn(evilTs)
	assert.equal(handled, 0)
	const evilRemoved = {
		key: { chat: CHAT, id: 'M1' },
		emoji: 'x',
		reactor: CHAT,
		timestampMs: Date.now(),
		get removed() {
			throw new Error('removed boom')
		}
	}
	handlerFn(evilRemoved)
	assert.equal(handled, 0)
	handlerFn({ key: { chat: CHAT, id: 'M1' }, emoji: 'x', reactor: CHAT, timestampMs: Date.now() })
	assert.equal(handled, 1)
	watcher.stop()
})
