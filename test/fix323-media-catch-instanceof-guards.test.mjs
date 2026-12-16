// fix323-media-catch-instanceof-guards.test.mjs — batch 3.0.23
// item 101 (HB-1004 addendum 236): instanceof checks inside catch
// blocks threw afresh on a revoked proxy thrown by the host,
// replacing the structured verdict with a raw TypeError at
// fourteen media sites. Every catch now classifies through a
// guarded probe. Trials fail without the fix.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { snapshotPlainValue } from '../dist/esm/services/content.js'
import { MediaService } from '../dist/esm/services/media.js'
import { PhotoReactions } from '../dist/esm/services/photo-reactions.js'
import { buildSoundSticker, sendSoundSticker } from '../dist/esm/services/sound-sticker.js'
import { buildMusicAllowlist } from '../dist/esm/services/status-stickers.js'
import { buildSticker, sendSticker } from '../dist/esm/services/sticker.js'
import { buildStickerExifPayload } from '../dist/esm/services/sticker-exif.js'
import { ViewOnceDownloader } from '../dist/esm/services/view-once-download.js'

const hasCode = (code) => (err) => err instanceof KernelError && err.code === code
const structured = (err) => err instanceof KernelError && typeof err.code === 'string'
const revoked = (target) => {
	const { proxy, revoke } = Proxy.revocable(target, {})
	revoke()
	return proxy
}
const revokedThrow = () => {
	throw revoked(new Error('host throw'))
}
const throwingGetterArray = () => {
	const list = []
	Object.defineProperty(list, '0', {
		get: () => {
			throw revoked(new Error('host throw'))
		}
	})
	list.length = 1
	return list
}
const node = (tag, attrs = {}, content) => (content === undefined ? { tag, attrs } : { tag, attrs, content })
const goodPort = () => ({
	query: async () =>
		node('iq', { type: 'result' }, [node('media_conn', { auth: 'tok', ttl: '60' }, [node('host', { hostname: 'mmg.whatsapp.net' })])]),
	onNode: () => () => {},
	sendNode: () => {}
})
const chunk = (cc, data) => {
	const out = new Uint8Array(8 + data.length + (data.length % 2))
	for (let i = 0; i < 4; i++) {
		out[i] = cc.charCodeAt(i)
	}
	new DataView(out.buffer).setUint32(4, data.length, true)
	out.set(data, 8)
	return out
}
const vp8lWebP = () => {
	const data = new Uint8Array(6) /* batch 3.0.25 item 210: VP8L data byte past the header */
	data[0] = 0x2f
	new DataView(data.buffer).setUint32(1, 7 | (7 << 14), true)
	const body = chunk('VP8L', data)
	const out = new Uint8Array(12 + body.length)
	out.set([0x52, 0x49, 0x46, 0x46])
	new DataView(out.buffer).setUint32(4, 4 + body.length, true)
	out.set([0x57, 0x45, 0x42, 0x50], 8)
	out.set(body, 12)
	return out
}
const upload = async (bytes) => ({
	url: 'https://mmg.whatsapp.net/v/abc',
	directPath: '/v/abc',
	fileSha256: new Uint8Array(createHash('sha256').update(bytes).digest()),
	fileEncSha256: new Uint8Array(32).fill(7),
	mediaKey: new Uint8Array(32)
})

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
	view.setUint32(14, 42, true)
	view.setUint32(18, seq >>> 0, true)
	page[26] = segs.length
	page.set(segs, 27)
	page.set(packet, 27 + segs.length)
	view.setUint32(22, oggCrc(page), true)
	return page
}
const oggAudio = () => {
	const head = new Uint8Array(19)
	head.set([...'OpusHead'].map((c) => c.charCodeAt(0)), 0)
	head[8] = 1
	head[9] = 1
	head[10] = 312 & 0xff
	head[11] = (312 >> 8) & 0xff
	new DataView(head.buffer).setUint32(12, 48000, true)
	const tags = new Uint8Array(16)
	tags.set([...'OpusTags'].map((c) => c.charCodeAt(0)), 0)
	const packet = new Uint8Array([(1 << 3) | 0, 1, 2, 3])
	const pages = [oggPage(0x02, 0, 0, head), oggPage(0x00, 0, 1, tags), oggPage(0x04, 312 + 960, 2, packet)]
	const out = new Uint8Array(pages.reduce((n, p) => n + p.length, 0))
	let at = 0
	for (const p of pages) {
		out.set(p, at)
		at += p.length
	}
	return out
}

const viewOnceMessage = {
	id: 'm1',
	chatId: '628123@s.whatsapp.net',
	from: '628123@s.whatsapp.net',
	fromMe: false,
	timestamp: 1_700_000_000,
	content: {
		viewOnceMessage: {
			message: {
				imageMessage: {
					mediaKey: new Uint8Array(32),
					directPath: '/v/abc',
					fileSha256: new Uint8Array(32),
					fileEncSha256: new Uint8Array(32)
				}
			}
		}
	}
}

test('item 101: host walks throwing a revoked value take the structured verdict', () => {
	assert.throws(() => new MediaService(goodPort(), undefined, { customUploadHosts: throwingGetterArray() }), hasCode('service/invalid-request'))
	assert.throws(() => buildMusicAllowlist(throwingGetterArray()), hasCode('content/music-invalid-allowlist'))
	assert.throws(() => buildStickerExifPayload({ packId: 'p1', emojis: throwingGetterArray() }), hasCode('service/invalid-request'))
	assert.throws(() => snapshotPlainValue(throwingGetterArray()), hasCode('content/invalid-shape'))
})

test('item 101: sticker surfaces classify a revoked host throw structurally', async () => {
	await assert.rejects(buildSticker(upload, vp8lWebP(), {}, { allowedUploadHosts: throwingGetterArray() }), hasCode('service/invalid-request'))
	await assert.rejects(buildSoundSticker(upload, vp8lWebP(), new Uint8Array([1]), {}, { allowedUploadHosts: throwingGetterArray() }), hasCode('service/invalid-request'))
	const sender = {
		send: async () => {
			throw revoked(new Error('host throw'))
		}
	}
	await assert.rejects(sendSticker(sender, '628123@s.whatsapp.net', vp8lWebP(), upload), structured)
	await assert.rejects(sendSoundSticker(sender, '628123@s.whatsapp.net', vp8lWebP(), oggAudio(), upload), structured)
})

test('item 101: view-once and photo-reaction catches classify a revoked host throw structurally', async () => {
	const downloader = new ViewOnceDownloader(async () => {
		throw revoked(new Error('host throw'))
	})
	await assert.rejects(downloader.downloadViewOnce(viewOnceMessage), structured)
	const entry = {}
	Object.defineProperty(entry, 'content', {
		get: () => {
			throw revoked(new Error('host throw'))
		}
	})
	assert.equal(downloader.onPlaceholderResend([entry]), 0, 'the batch isolates the entry without a raw escape')

	const options = {}
	Object.defineProperty(options, 'upload', {
		get: () => {
			throw revoked(new Error('host throw'))
		}
	})
	assert.throws(() => new PhotoReactions(options), hasCode('runtime/photo-reaction-invalid-options'))

	const badDescriptorUpload = async (bytes) => {
		const descriptor = await upload(bytes)
		Object.defineProperty(descriptor, 'mediaKey', {
			get: () => {
				throw revoked(new Error('host throw'))
			}
		})
		return descriptor
	}
	const reactions = new PhotoReactions({ upload: badDescriptorUpload, send: async () => {} })
	await assert.rejects(reactions.sendStickerReaction({ chat: '628123@s.whatsapp.net', id: 'm1' }, vp8lWebP()), structured)

	const throwingSend = new PhotoReactions({
		upload,
		send: async () => {
			throw revoked(new Error('host throw'))
		}
	})
	await assert.rejects(throwingSend.sendStickerReaction({ chat: '628123@s.whatsapp.net', id: 'm1' }, vp8lWebP()), structured)
})
