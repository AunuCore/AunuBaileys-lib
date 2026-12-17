// fix327-c4-sticker-options.test.mjs — batch
// 3.0.27 cluster C4-media item 81 (HB-1004
// add. 334, fix1147): sendSticker and
// sendSoundSticker resolved their options a
// second time after the upload to bound the send,
// so a flipping portTimeoutMs getter convicted a
// healthy send (or aborted it before it was
// tried) although the upload had already landed.
// The options now resolve once, before the build,
// and the same snapshot bounds the send. Trials
// fail without the fix; controls pin the honest
// sends. Fully offline.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { computeMediaEncSha256 } from '../dist/esm/services/media.js'
import { sendSoundSticker } from '../dist/esm/services/sound-sticker.js'
import { sendSticker } from '../dist/esm/services/sticker.js'

const sha256Of = (bytes) => new Uint8Array(createHash('sha256').update(bytes).digest())
const mkey = new Uint8Array(32).fill(0x33)

// ---- WebP fixture (same minimal VP8L shape the sticker suite uses) ----------------

const chunkBytes = (fourCC, data) => {
	const out = new Uint8Array(8 + data.length + (data.length % 2))
	for (let i = 0; i < 4; i++) {
		out[i] = fourCC.charCodeAt(i)
	}

	new DataView(out.buffer).setUint32(4, data.length, true)
	out.set(data, 8)
	return out
}

const vp8lWebP = (width, height) => {
	const bits = (width - 1) | ((height - 1) << 14)
	const data = new Uint8Array(6)
	data[0] = 0x2f
	new DataView(data.buffer).setUint32(1, bits, true)
	const chunk = chunkBytes('VP8L', data)
	const out = new Uint8Array(12 + chunk.length)
	out.set([0x52, 0x49, 0x46, 0x46], 0)
	new DataView(out.buffer).setUint32(4, 4 + chunk.length, true)
	out.set([0x57, 0x45, 0x42, 0x50], 8)
	out.set(chunk, 12)
	return out
}

// ---- Ogg/Opus fixture (structurally valid stream, 3 s) ------------------------------

const oggCrcTable = (() => {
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

const oggPage = (headerType, granule, seq, packet) => {
	const page = new Uint8Array(27 + 1 + packet.length)
	page.set([0x4f, 0x67, 0x67, 0x53], 0)
	page[5] = headerType
	const view = new DataView(page.buffer)
	view.setBigUint64(6, BigInt(granule), true)
	view.setUint32(14, 42, true)
	view.setUint32(18, seq, true)
	page[26] = 1
	page[27] = packet.length
	page.set(packet, 28)
	let crc = 0
	for (let i = 0; i < page.length; i++) {
		crc = (((crc << 8) >>> 0) ^ oggCrcTable[((crc >>> 24) & 0xff) ^ page[i]]) >>> 0
	}

	view.setUint32(22, crc, true)
	return page
}

const opusStream = () => {
	const head = new Uint8Array(19)
	head.set([...'OpusHead'].map((c) => c.charCodeAt(0)), 0)
	head[8] = 1
	head[9] = 1
	head[10] = 0x38
	head[11] = 0x01
	new DataView(head.buffer).setUint32(12, 48000, true)
	const tags = new Uint8Array(16)
	tags.set([...'OpusTags'].map((c) => c.charCodeAt(0)), 0)
	const pages = [oggPage(0x02, 0, 0, head), oggPage(0x00, 0, 1, tags)]
	for (let i = 0; i < 150; i++) {
		pages.push(oggPage(i === 149 ? 0x04 : 0x00, 312 + 960 * (i + 1), 2 + i, new Uint8Array([8, i & 0xff, 2, 3])))
	}

	const out = new Uint8Array(pages.reduce((n, p) => n + p.length, 0))
	let at = 0
	for (const p of pages) {
		out.set(p, at)
		at += p.length
	}

	return out
}

// ---- ports ---------------------------------------------------------------------------

const makePorts = () => {
	const uploads = []
	const sent = []
	const upload = async (bytes, mediaType) => {
		uploads.push({ bytes, mediaType })
		return {
			url: 'https://mmg.whatsapp.net/m/abc',
			fileSha256: sha256Of(bytes),
			fileEncSha256: computeMediaEncSha256(mkey, mediaType, bytes),
			mediaKey: mkey,
			directPath: '/m/abc',
			mediaKeyTimestamp: 1700000000
		}
	}
	const sender = {
		send: async (jid, content) => {
			// A healthy send that takes 30 ms of wall time.
			await new Promise((resolve) => setTimeout(resolve, 30))
			sent.push({ jid, content })
			return { id: 'MSG1' }
		}
	}
	return { uploads, sent, upload, sender }
}

// The port-timeout timers under test may be unref'd;
// hold a ref'd keepalive for the awaited span and
// always release it, so a failed assertion cannot
// hang the suite.
const withKeepalive = async (fn) => {
	const keepalive = setInterval(() => {}, 1000)
	try {
		return await fn()
	} finally {
		clearInterval(keepalive)
	}
}

const flippingTimeoutOptions = () => {
	let reads = 0
	const options = {}
	Object.defineProperty(options, 'portTimeoutMs', {
		get() {
			reads += 1
			return reads === 1 ? 120_000 : 1
		}
	})
	return { options, reads: () => reads }
}

const throwingTimeoutOptions = () => {
	let reads = 0
	const options = {}
	Object.defineProperty(options, 'portTimeoutMs', {
		get() {
			reads += 1
			if (reads > 1) {
				throw new Error('timeout boom')
			}

			return 120_000
		}
	})
	return { options, reads: () => reads }
}

// ---- trials -----------------------------------------------------------------------------

test('fix1147: a flipping portTimeoutMs cannot convict a healthy sticker send', async () => {
	const { uploads, sent, upload, sender } = makePorts()
	const { options, reads } = flippingTimeoutOptions()
	const built = await withKeepalive(() => sendSticker(sender, '628111@s.whatsapp.net', vp8lWebP(32, 32), upload, options))
	assert.equal(reads(), 1, 'the options resolve exactly once')
	assert.equal(uploads.length, 1)
	assert.equal(sent.length, 1, 'the healthy 30 ms send completes under the first-resolved timeout')
	assert.deepEqual(sent[0].content, built.content)
})

test('fix1147: a throwing portTimeoutMs on re-read cannot abort a sticker send after the upload', async () => {
	const { uploads, sent, upload, sender } = makePorts()
	const { options, reads } = throwingTimeoutOptions()
	await withKeepalive(() => sendSticker(sender, '628111@s.whatsapp.net', vp8lWebP(32, 32), upload, options))
	assert.equal(reads(), 1)
	assert.equal(uploads.length, 1)
	assert.equal(sent.length, 1, 'the send is tried')
})

test('fix1147: a flipping portTimeoutMs cannot convict a healthy sound-sticker send', async () => {
	const { uploads, sent, upload, sender } = makePorts()
	const { options, reads } = flippingTimeoutOptions()
	await withKeepalive(() =>
		sendSoundSticker(sender, '628111@s.whatsapp.net', vp8lWebP(32, 32), opusStream(), upload, options)
	)
	assert.equal(reads(), 1, 'the options resolve exactly once')
	assert.equal(uploads.length, 2)
	assert.equal(sent.length, 1)
})

test('fix1147: a throwing portTimeoutMs on re-read cannot abort a sound-sticker send after the uploads', async () => {
	const { uploads, sent, upload, sender } = makePorts()
	const { options, reads } = throwingTimeoutOptions()
	await withKeepalive(() =>
		sendSoundSticker(sender, '628111@s.whatsapp.net', vp8lWebP(32, 32), opusStream(), upload, options)
	)
	assert.equal(reads(), 1)
	assert.equal(uploads.length, 2)
	assert.equal(sent.length, 1, 'the send is tried')
})

test('fix1147 control: stable options send as before', async () => {
	const stickerPorts = makePorts()
	await withKeepalive(() =>
		sendSticker(stickerPorts.sender, '628111@s.whatsapp.net', vp8lWebP(32, 32), stickerPorts.upload, { portTimeoutMs: 5000 })
	)
	assert.equal(stickerPorts.sent.length, 1)
	const soundPorts = makePorts()
	await withKeepalive(() =>
		sendSoundSticker(soundPorts.sender, '628111@s.whatsapp.net', vp8lWebP(32, 32), opusStream(), soundPorts.upload, {
			portTimeoutMs: 5000
		})
	)
	assert.equal(soundPorts.sent.length, 1)
})
