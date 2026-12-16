// fix323-media-descriptor-shape-guards.test.mjs — batch 3.0.23
// item 99 (HB-1004 addendum 234): instanceof probes on revoked
// descriptor/credential values threw raw TypeErrors, and a
// revoked stream chunk or arrayBuffer burned the whole download
// resume budget. Trials fail without the fix.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { snapshotPlainValue } from '../dist/esm/services/content.js'
import { MediaService } from '../dist/esm/services/media.js'
import { buildSoundSticker } from '../dist/esm/services/sound-sticker.js'
import { buildSticker } from '../dist/esm/services/sticker.js'
import { readStickerExifFromWebP, writeWebpExif } from '../dist/esm/services/sticker-exif.js'
import { ViewOnceDownloader, extractViewOnceFromRawMessage, hasUsableMediaCredentials } from '../dist/esm/services/view-once-download.js'

const hasCode = (code) => (err) => err instanceof KernelError && err.code === code
const revoked = (target) => {
	const { proxy, revoke } = Proxy.revocable(target, {})
	revoke()
	return proxy
}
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

const descriptorUpload = (patch) => async (bytes) => ({
	url: 'https://mmg.whatsapp.net/v/abc',
	directPath: '/v/abc',
	fileSha256: new Uint8Array(createHash('sha256').update(bytes).digest()),
	fileEncSha256: new Uint8Array(32).fill(7),
	mediaKey: new Uint8Array(32),
	...patch
})
const node = (tag, attrs = {}, content) => (content === undefined ? { tag, attrs } : { tag, attrs, content })
const makeSvc = (fetchFn) => {
	const port = {
		query: async () =>
			node('iq', { type: 'result' }, [node('media_conn', { auth: 'tok', ttl: '60' }, [node('host', { hostname: 'mmg.whatsapp.net' })])]),
		onNode: () => () => {},
		sendNode: () => {}
	}
	return new MediaService(port, undefined, { fetch: fetchFn })
}
const blob = new Uint8Array(50).fill(9)
const sha = new Uint8Array(createHash('sha256').update(blob).digest())
const request = { directPath: '/v/abc', fileSha256: sha, fileEncSha256: sha, mediaType: 'image' }

test('item 99: revoked descriptor hash/key fields take the descriptor verdict', async () => {
	await assert.rejects(buildSticker(descriptorUpload({ fileEncSha256: revoked(new Uint8Array(32)) }), vp8lWebP()), hasCode('service/invalid-request'))
	await assert.rejects(buildSticker(descriptorUpload({ mediaKey: revoked(new Uint8Array(32)) }), vp8lWebP()), hasCode('service/invalid-request'))
	await assert.rejects(
		buildSoundSticker(descriptorUpload({ fileSha256: revoked(new Uint8Array(32)) }), vp8lWebP(), oggAudio()),
		hasCode('service/invalid-request')
	)
	await assert.rejects(
		buildSoundSticker(descriptorUpload({ fileEncSha256: revoked(new Uint8Array(32)) }), vp8lWebP(), oggAudio()),
		hasCode('service/invalid-request')
	)
	await assert.rejects(
		buildSoundSticker(descriptorUpload({ mediaKey: revoked(new Uint8Array(32)) }), vp8lWebP(), oggAudio()),
		hasCode('service/invalid-request')
	)
})

test('item 99: revoked store/credential values answer structurally, never raw', () => {
	assert.throws(
		() => new ViewOnceDownloader(async () => new Uint8Array(0), { recentMessages: revoked({}) }),
		hasCode('runtime/view-once-invalid-options')
	)
	const credentials = (mediaKey) => ({
		content: { image: { mediaKey, directPath: '/v/abc', fileSha256: new Uint8Array(32).fill(1), fileEncSha256: new Uint8Array(32).fill(2) } }
	})
	assert.equal(hasUsableMediaCredentials(credentials(revoked(new Uint8Array(32)))), false)
	assert.equal(hasUsableMediaCredentials(credentials(new Uint8Array(32))), true)
	const base = { id: 'm1', chatId: '628123@s.whatsapp.net', from: '628123@s.whatsapp.net', fromMe: false, timestamp: 1_700_000_000 }
	assert.equal(extractViewOnceFromRawMessage(revoked(new Uint8Array(8)), base), undefined)
	assert.throws(() => writeWebpExif(revoked(new Uint8Array(8)), new Uint8Array([1])), hasCode('service/invalid-request'))
	assert.equal(readStickerExifFromWebP(revoked(new Uint8Array(8))), undefined)
	assert.throws(() => snapshotPlainValue(revoked({})), hasCode('content/invalid-shape'))
})

test('item 99: a revoked stream chunk is a malformed response on the first fetch, not a resume burn', async () => {
	let fetches = 0
	const svc = makeSvc(async () => {
		fetches += 1
		let index = 0
		const results = [{ done: false, value: revoked(new Uint8Array(50)) }, { done: true, value: undefined }]
		return {
			ok: true,
			status: 200,
			headers: { get: (name) => (name.toLowerCase() === 'content-length' ? String(blob.length) : null) },
			body: { getReader: () => ({ read: async () => results[Math.min(index++, 1)], cancel: async () => {} }) },
			json: async () => ({}),
			arrayBuffer: async () => blob.buffer.slice(blob.byteOffset, blob.byteOffset + blob.byteLength)
		}
	})
	await assert.rejects(svc.downloadMedia(request), hasCode('service/download-failed'))
	assert.equal(fetches, 1)
})

test('item 99: a revoked arrayBuffer answer is a malformed response on the first fetch', async () => {
	let fetches = 0
	const svc = makeSvc(async () => {
		fetches += 1
		return {
			ok: true,
			status: 200,
			headers: { get: (name) => (name.toLowerCase() === 'content-length' ? String(blob.length) : null) },
			json: async () => ({}),
			// A native promise fulfils with a proxy revoked after
			// resolution; resolving with an already-revoked proxy
			// would reject during the thenable check instead.
			arrayBuffer: () => {
				const { proxy, revoke } = Proxy.revocable(new ArrayBuffer(50), {})
				const promise = Promise.resolve(proxy)
				revoke()
				return promise
			}
		}
	})
	await assert.rejects(svc.downloadMedia(request), hasCode('service/download-failed'))
	assert.equal(fetches, 1)
	// Control: a plain non-buffer answer also refuses in one fetch.
	let controlFetches = 0
	const control = makeSvc(async () => {
		controlFetches += 1
		return {
			ok: true,
			status: 200,
			headers: { get: () => null },
			json: async () => ({}),
			arrayBuffer: async () => 42
		}
	})
	await assert.rejects(control.downloadMedia(request), hasCode('service/download-failed'))
	assert.equal(controlFetches, 1)
})
