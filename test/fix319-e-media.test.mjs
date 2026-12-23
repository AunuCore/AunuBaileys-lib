// fix319-e-media.test.mjs — 3.0.19 media batch regression tests:
// HB-974 add. 3, HB-1018 add. 20/25, HB-982 add. 11/18,
// HB-1004 add. 61/68, HB-676 add. 34/38.
//
// Padded/control-bearing locators used to be sent verbatim and
// cached, host/mention/sticker collections were materialised whole
// before their caps, getters were re-read at media gates, a
// shadowed length let an empty media key pass, and async
// unsubscribe / reader-cancel thenables orphaned rejections.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { buildSocialPreview } from '../dist/esm/services/link-preview.js'
import {
	isValidMediaDirectPath,
	isValidMediaDownloadUrl,
	MediaService
} from '../dist/esm/services/media.js'
import { PhotoReactions, ReactionTapWatcher } from '../dist/esm/services/photo-reactions.js'
import { buildSoundSticker, sendSoundSticker } from '../dist/esm/services/sound-sticker.js'

const hasCode = (code) => (error) => error && error.code === code
const tick = () => new Promise((resolve) => setTimeout(resolve, 10))
// HB-1037 addendum 2 fixture amendment: a real VP8L container.
const WEBP = new Uint8Array(Buffer.from('524946461c000000574542505650384c0f0000002f09c002000000000000000000000000', 'hex'))
const CHAT = '628111@s.whatsapp.net'

// Minimal VP8L WebP the EXIF stamper can size (fix318 pattern).
const vp8lWebP = (width, height) => {
	const bits = (width - 1) | ((height - 1) << 14)
	const data = new Uint8Array(6) /* batch 3.0.25 item 210: VP8L data byte past the header */
	data[0] = 0x2f
	new DataView(data.buffer).setUint32(1, bits, true)
	const chunk = new Uint8Array(8 + data.length + (data.length % 2))
	chunk.set([0x56, 0x50, 0x38, 0x4c], 0)
	new DataView(chunk.buffer).setUint32(4, data.length, true)
	chunk.set(data, 8)
	const out = new Uint8Array(12 + chunk.length)
	out.set([0x52, 0x49, 0x46, 0x46], 0)
	new DataView(out.buffer).setUint32(4, 4 + chunk.length, true)
	out.set([0x57, 0x45, 0x42, 0x50], 8)
	out.set(chunk, 12)
	return out
}

const node = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) {
		built.content = content
	}

	return built
}

class MediaFakePort {
	constructor(hosts = ['up.example.test'], auth = 'auth-token') {
		this.hosts = hosts
		this.auth = auth
		this.me = { id: '628111@s.whatsapp.net', name: 'Tester' }
	}

	sendNode() {}

	async query() {
		return node('iq', { type: 'result' }, [
			node(
				'media_conn',
				{ auth: this.auth, ttl: '3600' },
				this.hosts.map((hostname) =>
					typeof hostname === 'string' ? node('host', { hostname }) : hostname
				)
			)
		])
	}

	onNode() {
		return () => {}
	}

	state() {
		return 'registered'
	}

	creds() {
		return { me: this.me, registrationId: 42 }
	}
}

const uploadService = (payload, port = new MediaFakePort()) => {
	let fetches = 0
	const fetch = async () => {
		fetches += 1
		const body = new TextEncoder().encode(JSON.stringify(payload))
		return {
			ok: true,
			status: 200,
			json: async () => JSON.parse(new TextDecoder().decode(body)),
			arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength),
			headers: { get: () => null }
		}
	}

	return { media: new MediaService(port, undefined, { fetch }), fetches: () => fetches }
}

const upload = (media, mediaKey = new Uint8Array(32).fill(9)) =>
	media.uploadMedia(new Uint8Array([1, 2, 3]), { mediaType: 'image', mediaKey })

const descriptor = (patch = {}) => ({
	url: 'https://mmg.whatsapp.net/v/x',
	mimetype: 'image/webp',
	// HB-957 addendum 2 fixture amendment: the hash of WEBP,
	// the bytes every photo send below uploads.
	fileSha256: new Uint8Array(createHash('sha256').update(WEBP).digest()),
	// HB-957 addendum 3 + HB-1018 addendum 86 (G50): the
	// descriptor names the 10x12 bytes and carries a key.
	mediaKey: new Uint8Array(32).fill(9),
	directPath: '/v/x',
	width: 10,
	height: 12,
	...patch
})

const photoReactions = (uploadPort) => {
	const sent = []
	const reactions = new PhotoReactions({
		upload: uploadPort,
		send: async (chat, content) => { sent.push({ chat, content }) } // fix1997: void ack (push number is a refused primitive ack)
	})
	return { reactions, sent }
}

// ---- HB-974 addendum 3 -------------------------------------------------------

test('HB-974 add. 3: padded/internal-whitespace descriptor url and mimetype are refused and never cached', async () => {
	for (const patch of [
		{ url: ' https://mmg.whatsapp.net/v/x ' },
		{ url: 'https://mmg.whatsapp.net/v/ x' },
		{ mimetype: ' image/webp ' }
	]) {
		let uploads = 0
		const { reactions, sent } = photoReactions(async () => {
			uploads += 1
			return uploads === 1 ? descriptor(patch) : descriptor()
		})
		await assert.rejects(
			() => reactions.sendStickerReaction({ chat: CHAT, id: 'M1' }, WEBP),
			hasCode('runtime/photo-reaction-invalid-upload')
		)
		assert.equal(reactions.cachedUploads, 0)
		assert.equal(sent.length, 0)
		// Retry uploads again instead of reusing a poisoned entry.
		assert.equal(await reactions.sendStickerReaction({ chat: CHAT, id: 'M1' }, WEBP), 1)
		assert.equal(uploads, 2)
		assert.equal(sent.length, 1)
	}
})

// ---- HB-1018 addendum 20 (residue: link-preview.ts, not media-owned) ---------

test('HB-1018 add. 20: social preview refuses a padded or tab-bearing url', () => {
	for (const url of [' https://example.test/page ', 'https://example.test/pa\tge']) {
		assert.throws(
			() => buildSocialPreview({ text: 'look', url }),
			hasCode('content/social-preview-invalid-input')
		)
	}

	const control = buildSocialPreview({ text: 'look', url: 'https://example.test/page', title: ' Title ' })
	assert.equal(control.content.extendedText.matchedText, 'https://example.test/page')
	assert.equal(control.content.extendedText.title, ' Title ')
})

// ---- HB-1018 addendum 25 -----------------------------------------------------

test('HB-1018 add. 25: media locator predicates refuse C0/DEL controls', () => {
	assert.equal(isValidMediaDirectPath('/v/\u0001x'), false)
	assert.equal(isValidMediaDirectPath('/v/x\u007f'), false)
	assert.equal(isValidMediaDirectPath('/v/x'), true)
	assert.equal(isValidMediaDownloadUrl('https://mmg.whatsapp.net/v/\u0001x'), false)
	assert.equal(isValidMediaDownloadUrl('https://mmg.whatsapp.net/v/x'), true)
})

test('HB-1018 add. 25: control-bearing media_conn auth and upload-response locators are refused', async () => {
	const badAuth = uploadService(
		{ direct_path: '/dl/ok', url: 'https://mmg.whatsapp.net/dl/ok' },
		new MediaFakePort(['up.example.test'], 'auth\u0001token')
	)
	await assert.rejects(() => upload(badAuth.media), hasCode('service/invalid-response'))
	assert.equal(badAuth.fetches(), 0)

	// Batch 3.0.27 (HB-878 add.27): a control-bearing locator beside
	// a valid companion is dropped and the pair re-derived clean;
	// the control byte never reaches the returned locator.
	for (const payload of [
		{ direct_path: '/dl/\u0001ok', url: 'https://mmg.whatsapp.net/dl/ok' },
		{ direct_path: '/dl/ok', url: 'https://mmg.whatsapp.net/dl/\u0001ok' }
	]) {
		const { media } = uploadService(payload)
		const out = await upload(media)
		assert.ok(out.url.endsWith('/dl/ok') && !out.url.includes('\u0001'), `control byte survived in ${out.url}`)
		assert.equal(out.directPath, '/dl/ok')
	}
	// Both locators control-bearing: nothing valid to derive from.
	const both = uploadService({ direct_path: '/dl/\u0001ok', url: 'https://mmg.whatsapp.net/dl/\u0001ok' })
	await assert.rejects(() => upload(both.media), hasCode('service/invalid-response'))
})

test('HB-1018 add. 25: photo-reaction key/descriptor and sound-sticker url/jid refuse controls', async () => {
	const { reactions, sent } = photoReactions(async () => descriptor({ url: 'https://mmg.whatsapp.net/v/\u0001x' }))
	await assert.rejects(
		() => reactions.sendStickerReaction({ chat: '628111\u0001@s.whatsapp.net', id: 'M1' }, WEBP),
		hasCode('runtime/photo-reaction-invalid-key')
	)
	await assert.rejects(
		() => reactions.sendStickerReaction({ chat: CHAT, id: 'M\u007f1' }, WEBP),
		hasCode('runtime/photo-reaction-invalid-key')
	)
	await assert.rejects(
		() => reactions.sendStickerReaction({ chat: CHAT, id: 'M1' }, WEBP),
		hasCode('runtime/photo-reaction-invalid-upload')
	)
	assert.equal(sent.length, 0)
	assert.equal(reactions.cachedUploads, 0)

	const paddedUpload = async (bytes) => ({ url: 'https://mmg.whatsapp.net/\u0001x', fileSha256: new Uint8Array(createHash('sha256').update(bytes).digest()) })
	await assert.rejects(
		() => buildSoundSticker(paddedUpload, vp8lWebP(64, 64), new Uint8Array(100)),
		hasCode('service/invalid-request')
	)
	await assert.rejects(
		() =>
			sendSoundSticker(
				{ send: async () => {} },
				'628111\u0001@s.whatsapp.net',
				vp8lWebP(64, 64),
				new Uint8Array(100),
				paddedUpload
			),
		hasCode('service/invalid-request')
	)
})

// ---- HB-982 addendum 11 ------------------------------------------------------

test('HB-982 add. 11: advertised media hosts are capped before retention', async () => {
	const hosts = Array.from({ length: 5000 }, (_, index) => `h${index}.example.test`)
	const { media } = uploadService({}, new MediaFakePort(hosts))
	const info = await media.refreshMediaConn(true)
	assert.ok(info.hosts.length <= 64, `retained ${info.hosts.length} hosts`)
	assert.equal(info.hosts[0].hostname, 'h0.example.test')
})

test('HB-982 add. 11: custom upload hosts are scanned under a cap, not spread whole', () => {
	let reads = 0
	const customUploadHosts = new Array(20000)
	for (let index = 0; index < customUploadHosts.length; index += 1) {
		Object.defineProperty(customUploadHosts, index, {
			get() {
				reads += 1
				return `h${index}.example.test`
			}
		})
	}

	new MediaService(new MediaFakePort(), undefined, { customUploadHosts })
	assert.ok(reads <= 256, `read ${reads} custom hosts`)
})

test('HB-982 add. 11: distinct sticker cap refuses inside the loop', async () => {
	let reads = 0
	const stickers = new Array(5000)
	for (let index = 0; index < stickers.length; index += 1) {
		Object.defineProperty(stickers, index, {
			get() {
				reads += 1
				return new Uint8Array([index & 0xff, (index >> 8) & 0xff, 1])
			}
		})
	}

	const { reactions } = photoReactions(async () => descriptor())
	await assert.rejects(
		() => reactions.sendStickerReaction({ chat: CHAT, id: 'M1' }, stickers),
		hasCode('runtime/photo-reaction-too-many-stickers')
	)
	assert.ok(reads < 100, `read ${reads} stickers before refusing`)
})

test('HB-982 add. 11: sound-sticker mentions are capped before copying', async () => {
	let reads = 0
	const mentions = new Array(20000)
	for (let index = 0; index < mentions.length; index += 1) {
		Object.defineProperty(mentions, index, {
			get() {
				reads += 1
				return CHAT
			}
		})
	}

	let uploads = 0
	await assert.rejects(
		() =>
			buildSoundSticker(
				async () => {
					uploads += 1
					return { url: 'https://mmg.whatsapp.net/x', fileSha256: new Uint8Array(32).fill(1) }
				},
				vp8lWebP(64, 64),
				new Uint8Array(100),
				{ mentions }
			),
		hasCode('service/invalid-request')
	)
	assert.equal(reads, 0)
	assert.equal(uploads, 0)
})

// ---- HB-982 addendum 18 ------------------------------------------------------

test('HB-982 add. 18: descriptor snapshot copies only recorded fields', async () => {
	let extraReads = 0
	const uploaded = descriptor()
	for (let index = 0; index < 20000; index += 1) {
		Object.defineProperty(uploaded, `extra${index}`, {
			enumerable: true,
			get() {
				extraReads += 1
				return index
			}
		})
	}

	const { reactions, sent } = photoReactions(async () => uploaded)
	assert.equal(await reactions.sendStickerReaction({ chat: CHAT, id: 'M1' }, WEBP), 1)
	assert.equal(extraReads, 0)
	assert.equal(sent[0].content.sticker.url, 'https://mmg.whatsapp.net/v/x')
	assert.equal(Object.keys(sent[0].content.sticker).some((field) => field.startsWith('extra')), false)
})

// ---- HB-1004 addendum 61 -----------------------------------------------------

test('HB-1004 add. 61: watcher snapshots options and pins onReaction once', async () => {
	let handler
	let onReactionReads = 0
	const source = {
		get onReaction() {
			onReactionReads += 1
			if (onReactionReads > 1) {
				throw new Error('flipped')
			}

			return (registered) => {
				handler = registered
				return () => {}
			}
		}
	}
	const options = { allow: () => false }
	const taps = []
	const watcher = new ReactionTapWatcher(source, (event) => taps.push(event), options)
	options.allow = () => true
	handler({ key: { chat: CHAT, id: 'M1' }, emoji: '😀', reactor: CHAT, timestampMs: Date.now() })
	await tick()
	assert.equal(taps.length, 0)
	watcher.stop()
})


// HB-1041 addendum 2 (G50): sound-sticker audio is probed as
// Ogg/Opus before upload, so fixture audio is a real minimal
// stream instead of garbage bytes.
const oggAudio = (() => {
	const table = new Uint32Array(256)
	for (let i = 0; i < 256; i++) {
		let r = (i << 24) >>> 0
		for (let j = 0; j < 8; j++) {
			r = r & 0x80000000 ? ((r << 1) ^ 0x04c11db7) >>> 0 : (r << 1) >>> 0
		}
		table[i] = r >>> 0
	}
	const crc = (page) => {
		let c = 0
		for (let i = 0; i < page.length; i++) {
			c = (((c << 8) >>> 0) ^ table[((c >>> 24) & 0xff) ^ page[i]]) >>> 0
		}
		return c >>> 0
	}
	const page = (type, granule, seq, packet) => {
		const out = new Uint8Array(28 + packet.length)
		out.set([0x4f, 0x67, 0x67, 0x53], 0)
		out[5] = type
		const view = new DataView(out.buffer)
		view.setBigUint64(6, BigInt(granule), true)
		view.setUint32(14, 42, true)
		view.setUint32(18, seq, true)
		out[26] = 1
		out[27] = packet.length
		out.set(packet, 28)
		view.setUint32(22, crc(out), true)
		return out
	}
	const head = new Uint8Array(19)
	head.set([...'OpusHead'].map((c) => c.charCodeAt(0)), 0)
	head[8] = 1
	head[9] = 1
	new DataView(head.buffer).setUint32(12, 48000, true)
	const tags = new Uint8Array(16)
	tags.set([...'OpusTags'].map((c) => c.charCodeAt(0)), 0)
	return new Uint8Array([
		...page(0x02, 0, 0, head),
		...page(0x00, 0, 1, tags),
		...page(0x00, 960, 2, new Uint8Array([8, 1, 2, 3])),
		...page(0x04, 1920, 3, new Uint8Array([8, 2, 3, 4]))
	])
})()

test('HB-1004 add. 61: sound-sticker sender.send is pinned once', async () => {
	let sendReads = 0
	const sent = []
	const sender = {
		get send() {
			sendReads += 1
			if (sendReads > 1) {
				throw new Error('flipped')
			}

			return async (jid, content) => { sent.push({ jid, content }) } // fix1996: void ack (push number is a refused primitive ack)
		}
	}
	const uploadPort = async (bytes) => ({ url: 'https://mmg.whatsapp.net/x', fileSha256: new Uint8Array(createHash('sha256').update(bytes).digest()), mediaKey: new Uint8Array(32).fill(9) })
	await sendSoundSticker(sender, CHAT, vp8lWebP(64, 64), oggAudio, uploadPort)
	assert.equal(sent.length, 1)
	assert.equal(sent[0].jid, CHAT)
})

test('HB-1004 add. 61: media_conn maxContentLengthBytes is read exactly once', async () => {
	let reads = 0
	const attrs = { hostname: 'up.example.test' }
	Object.defineProperty(attrs, 'maxContentLengthBytes', {
		get() {
			reads += 1
			return reads === 1 ? '1000' : '5'
		}
	})
	const { media } = uploadService({}, new MediaFakePort([node('host', attrs)]))
	const info = await media.refreshMediaConn(true)
	assert.equal(reads, 1)
	assert.equal(info.hosts[0].maxContentLengthBytes, 1000)
})

test('HB-1004 add. 61: download response headers object is pinned once', async () => {
	const blob = new Uint8Array([1, 2, 3, 4])
	const digest = new Uint8Array(createHash('sha256').update(blob).digest())
	let headersReads = 0
	let fetches = 0
	const fetch = async () => {
		fetches += 1
		return {
			ok: true,
			status: 200,
			json: async () => ({}),
			arrayBuffer: async () => blob.buffer.slice(0),
			get headers() {
				headersReads += 1
				const length = headersReads === 1 ? String(blob.length) : '9999'
				return { get: (name) => (name === 'content-length' ? length : null) }
			}
		}
	}
	const media = new MediaService(new MediaFakePort(), undefined, { fetch })
	const out = await media.downloadMedia({
		url: 'https://mmg.whatsapp.net/v/x',
		mediaType: 'image',
		fileSha256: digest,
		fileEncSha256: digest
	})
	assert.deepEqual([...out], [...blob])
	assert.equal(headersReads, 1)
	assert.equal(fetches, 1)
})

// ---- HB-676 addendum 34 ------------------------------------------------------

test('HB-676 add. 34: async unsubscribe is adopted; stop before resolve still unsubscribes', async () => {
	let resolveUnsubscribe
	let unsubscribed = 0
	const source = {
		onReaction: () =>
			new Promise((resolve) => {
				resolveUnsubscribe = resolve
			})
	}
	const watcher = new ReactionTapWatcher(source, () => {}, { allow: () => true })
	watcher.stop()
	resolveUnsubscribe(() => {
		unsubscribed += 1
	})
	await tick()
	assert.equal(unsubscribed, 1)
	assert.equal(watcher.handlerErrorCount, 0)
})

test('HB-676 add. 34: rejected async unsubscribe is counted, not orphaned', async () => {
	const unhandled = []
	const onUnhandled = (reason) => unhandled.push(reason)
	process.on('unhandledRejection', onUnhandled)
	try {
		const watcher = new ReactionTapWatcher(
			{ onReaction: () => Promise.reject(new Error('subscribe failed')) },
			() => {},
			{ allow: () => true }
		)
		await tick()
		assert.equal(watcher.handlerErrorCount, 1)
		watcher.stop()
	} finally {
		process.off('unhandledRejection', onUnhandled)
	}

	assert.deepEqual(unhandled, [])
})

// ---- HB-1004 addendum 68 -----------------------------------------------------

test('HB-1004 add. 68: shadowed media-key length cannot pass the 32-byte gate', async () => {
	for (const actual of [0, 50000]) {
		const mediaKey = new Uint8Array(actual)
		Object.defineProperty(mediaKey, 'length', { value: 32 })
		const { media, fetches } = uploadService({ direct_path: '/dl/ok', url: 'https://mmg.whatsapp.net/dl/ok' })
		await assert.rejects(() => upload(media, mediaKey), hasCode('service/invalid-request'))
		assert.equal(fetches(), 0)
	}

	const control = uploadService({ direct_path: '/dl/ok', url: 'https://mmg.whatsapp.net/dl/ok' })
	const out = await upload(control.media)
	assert.equal(out.mediaKey.length, 32)
})

// ---- HB-676 addendum 38 ------------------------------------------------------

test('HB-676 add. 38: reader.cancel thenable/catch-return rejections are isolated', async () => {
	const blob = new Uint8Array([1, 2, 3, 4])
	const digest = new Uint8Array(createHash('sha256').update(blob).digest())
	const unhandled = []
	const onUnhandled = (reason) => unhandled.push(reason)
	process.on('unhandledRejection', onUnhandled)
	try {
		for (const cancel of [
			() => ({ then: (onFulfilled, onRejected) => onRejected(new Error('cancel failed')) }),
			() => ({ catch: () => Promise.reject(new Error('cancel failed')) })
		]) {
			let read = false
			const fetch = async () => ({
				ok: true,
				status: 200,
				json: async () => ({}),
				arrayBuffer: async () => blob.buffer.slice(0),
				headers: { get: () => null },
				body: {
					getReader: () => ({
						read: async () => {
							if (read) {
								return { done: true, value: undefined }
							}

							read = true
							return { done: false, value: blob }
						},
						cancel
					})
				}
			})
			const media = new MediaService(new MediaFakePort(), undefined, { fetch })
			const out = await media.downloadMedia({
				url: 'https://mmg.whatsapp.net/v/x',
				mediaType: 'image',
				fileSha256: digest,
				fileEncSha256: digest
			})
			assert.deepEqual([...out], [...blob])
		}

		await tick()
	} finally {
		process.off('unhandledRejection', onUnhandled)
	}

	assert.deepEqual(unhandled, [])
})
