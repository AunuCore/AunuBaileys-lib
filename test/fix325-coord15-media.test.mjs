// fix325-coord15-media.test.mjs — batch 3.0.25 COORD15
// items 415 (HB-1073 add. 10), 417 (HB-698 add. 45),
// 418 (HB-698 add. 46), 419 (HB-676 add. 146).
// Trials fail without the fixes; controls pin the
// honest flows. Fully offline.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { computeMediaEncSha256, MediaService } from '../dist/esm/services/media.js'
import { computeMediaMetadata } from '../dist/esm/services/media-inspect.js'
import { sendSoundSticker } from '../dist/esm/services/sound-sticker.js'
import { sendSticker } from '../dist/esm/services/sticker.js'

const flush = () => new Promise((resolve) => setImmediate(resolve))
const attempt = async (fn) => {
	try {
		return { ok: true, value: await fn() }
	} catch (err) {
		return {
			ok: false,
			code: err && typeof err.code === 'string' ? err.code : `raw:${err && err.name}`,
			err
		}
	}
}
const sha = (bytes) => new Uint8Array(createHash('sha256').update(bytes).digest())

// ---- item 415: standard tkhd layout ------------------------------------------------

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

// The standard tkhd layout (ISO-BMFF): v0 carries
// width/height at payload offsets 76/80 inside an
// 84-byte payload; v1 at 88/92 inside 96 bytes.
const tkhdStandard = (width, height, version = 0) => {
	const payload = new Uint8Array(version === 1 ? 96 : 84)
	payload[0] = version
	// HB-1073 add. 17: a disabled track contributes no
	// dimensions; the standard fixture is an enabled track.
	payload[3] = 1
	const at = version === 1 ? 88 : 76
	payload.set(u32be(width * 65536), at)
	payload.set(u32be(height * 65536), at + 4)
	return box('tkhd', payload)
}

// The shifted layout the pre-fix reader expected:
// 8 bytes past the standard width slot.
const tkhdShifted = (width, height) => {
	const payload = new Uint8Array(92)
	payload[3] = 1
	payload.set(u32be(width * 65536), 84)
	payload.set(u32be(height * 65536), 88)
	return box('tkhd', payload)
}

const hdlr = (handler) => {
	const payload = new Uint8Array(24)
	payload.set(new TextEncoder().encode(handler), 8)
	return box('hdlr', payload)
}

const mp4WithTkhd = (tkhdBox) =>
	concat(
		box('ftyp', new TextEncoder().encode('isom0000isom')),
		box('moov', concat(mvhdV0(1000, 5000), box('trak', concat(tkhdBox, box('mdia', hdlr('vide'))))))
	)

test('item 415: a standard v0 tkhd yields its dimensions', () => {
	const meta = computeMediaMetadata(mp4WithTkhd(tkhdStandard(640, 360, 0)))
	assert.equal(meta.width, 640)
	assert.equal(meta.height, 360)
	assert.equal(meta.seconds, 5)
})

test('item 415: a standard v1 tkhd yields its dimensions', () => {
	const meta = computeMediaMetadata(mp4WithTkhd(tkhdStandard(800, 450, 1)))
	assert.equal(meta.width, 800)
	assert.equal(meta.height, 450)
})

test('item 415 control: the shifted layout names no dimensions', () => {
	const meta = computeMediaMetadata(mp4WithTkhd(tkhdShifted(640, 360)))
	assert.equal(meta.width, undefined, 'bytes 8 past the width slot are not a width')
	assert.equal(meta.height, undefined)
	assert.equal(meta.seconds, 5, 'the duration verdict is untouched')
})

// ---- item 417: refresh tail generation ----------------------------------------------

const mediaConnResult = (auth) => ({
	tag: 'iq',
	attrs: { type: 'result' },
	content: [{ tag: 'media_conn', attrs: { auth, ttl: '3600' }, content: [{ tag: 'host', attrs: { hostname: 'mmg.whatsapp.net' } }] }]
})

test('item 417: a refresh whose clock restarts the service writes no cache', async () => {
	let queries = 0
	let svc
	let armed = true
	svc = new MediaService(
		{
			query: async () => {
				queries += 1
				return mediaConnResult(queries === 1 ? 'AUTH1' : 'AUTH2')
			}
		},
		undefined,
		{
			now: () => {
				if (armed) {
					armed = false
					svc.dispose()
					svc.start()
				}

				return 1_700_000_000_000
			},
			timeoutMs: 5000
		}
	)
	const first = await attempt(() => svc.refreshMediaConn())
	assert.equal(first.code, 'service/disposed')
	const second = await svc.refreshMediaConn()
	assert.equal(second.auth, 'AUTH2', 'the dead generation must not have cached AUTH1 into the new lifecycle')
	assert.equal(queries, 2)
	svc.dispose()
})

test('item 417 control: a plain refresh caches and serves without a second query', async () => {
	let queries = 0
	const svc = new MediaService(
		{
			query: async () => {
				queries += 1
				return mediaConnResult('AUTH1')
			}
		},
		undefined,
		{ now: () => 1_700_000_000_000, timeoutMs: 5000 }
	)
	assert.equal((await svc.refreshMediaConn()).auth, 'AUTH1')
	assert.equal((await svc.refreshMediaConn()).auth, 'AUTH1')
	assert.equal(queries, 1)
	svc.dispose()
})

// ---- item 418: transfer abort on dispose ---------------------------------------------

test('item 418: dispose stops a hanging body read with the disposed verdict', async () => {
	const blob = Uint8Array.from({ length: 74 }, (_, i) => (i * 7 + 3) % 251)
	const h = sha(blob)
	let reads = 0
	let cancelled = false
	let fetchSignal
	const reader = {
		read: () => {
			reads += 1
			if (reads === 1) {
				return Promise.resolve({ done: false, value: blob.subarray(0, 30) })
			}

			return new Promise(() => {})
		},
		cancel: async () => {
			cancelled = true
		}
	}
	const svc = new MediaService(
		{ query: async () => mediaConnResult('AUTH1') },
		undefined,
		{
			fetch: async (url, init) => {
				fetchSignal = init.signal
				return {
					ok: true,
					status: 200,
					json: async () => ({}),
					arrayBuffer: async () => new ArrayBuffer(0),
					body: { getReader: () => reader },
					headers: { get: () => null }
				}
			},
			timeoutMs: 3000
		}
	)
	const startedAt = Date.now()
	const download = attempt(() =>
		svc.downloadMedia({
			mediaType: 'image',
			fileSha256: h,
			fileEncSha256: h,
			url: 'https://mmg.whatsapp.net/v/c15-418'
		})
	)
	for (let i = 0; i < 50 && reads < 2; i++) {
		await flush()
	}

	assert.ok(reads >= 2, 'the body read is in flight')
	svc.dispose()
	const outcome = await download
	assert.equal(outcome.code, 'service/disposed')
	assert.ok(Date.now() - startedAt < 2500, 'the read stops at dispose, not at the fetch timeout')
	assert.equal(fetchSignal.aborted, true, 'the fetch signal carries the abort')
	assert.equal(cancelled, true, 'the reader is cancelled')
})

test('item 418 control: a healthy stream downloads whole', async () => {
	const blob = Uint8Array.from({ length: 74 }, (_, i) => (i * 7 + 3) % 251)
	const h = sha(blob)
	let index = 0
	const reader = {
		read: async () => {
			if (index === 0) {
				index += 1
				return { done: false, value: blob.subarray(0, 30) }
			}

			if (index === 1) {
				index += 1
				return { done: false, value: blob.subarray(30) }
			}

			return { done: true, value: undefined }
		},
		cancel: async () => {}
	}
	const svc = new MediaService(
		{ query: async () => mediaConnResult('AUTH1') },
		undefined,
		{
			fetch: async () => ({
				ok: true,
				status: 200,
				json: async () => ({}),
				arrayBuffer: async () => new ArrayBuffer(0),
				body: { getReader: () => reader },
				headers: { get: () => null }
			}),
			timeoutMs: 3000
		}
	)
	const out = await svc.downloadMedia({
		mediaType: 'image',
		fileSha256: h,
		fileEncSha256: h,
		url: 'https://mmg.whatsapp.net/v/c15-418-control'
	})
	assert.deepEqual(out, blob)
	svc.dispose()
})

// ---- item 419: sticker build carried on send failure ----------------------------------

const mkey = new Uint8Array(32).fill(0x33)
const uploadDescriptorBase = {
	url: 'https://mmg.whatsapp.net/m/abc',
	mediaKey: mkey,
	directPath: '/m/abc',
	mediaKeyTimestamp: 1700000000
}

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

test('item 419: a sticker send failure carries the built sticker for a no-reupload retry', async () => {
	const uploads = []
	const upload = async (bytes, mediaType) => {
		uploads.push({ bytes, mediaType })
		return { ...uploadDescriptorBase, fileSha256: sha(bytes), fileEncSha256: computeMediaEncSha256(mkey, 'sticker', bytes) }
	}
	let sendCalls = 0
	const sentContents = []
	const sender = {
		send: async (jid, content) => {
			sendCalls += 1
			if (sendCalls === 1) {
				throw new Error('relay down')
			}

			sentContents.push(content)
			return { id: 'MSG-RETRY' }
		}
	}
	const outcome = await attempt(() => sendSticker(sender, '628111@s.whatsapp.net', vp8lWebP(32, 32), upload))
	assert.equal(outcome.code, 'service/sticker-send-failed')
	const built = outcome.err.context.builtSticker
	assert.ok(built !== undefined, 'the verdict carries the built sticker')
	assert.ok(built.content !== undefined && built.protoBytes !== undefined)
	// The host retry: send the carried content directly.
	await sender.send('628111@s.whatsapp.net', built.content)
	assert.equal(sentContents.length, 1)
	assert.deepEqual(sentContents[0], built.content)
	assert.equal(uploads.length, 1, 'the retry re-uploads nothing')
})

test('item 419: a structured send failure keeps its code and still carries the build', async () => {
	const upload = async (bytes) => ({
		...uploadDescriptorBase,
		fileSha256: sha(bytes),
		fileEncSha256: computeMediaEncSha256(mkey, 'sticker', bytes)
	})
	const sender = {
		send: async () => {
			throw new KernelError('session/send-failed', 'the relay refused', { detail: 'x' })
		}
	}
	const outcome = await attempt(() => sendSticker(sender, '628111@s.whatsapp.net', vp8lWebP(32, 32), upload))
	assert.equal(outcome.code, 'session/send-failed', 'the structured code survives')
	assert.equal(outcome.err.context.detail, 'x', 'the structured context survives')
	assert.ok(outcome.err.context.builtSticker !== undefined)
})

test('item 419: a sound-sticker send failure carries the built sound sticker', async () => {
	const uploads = []
	const upload = async (bytes, mediaType) => {
		uploads.push({ bytes, mediaType })
		return { ...uploadDescriptorBase, fileSha256: sha(bytes), fileEncSha256: computeMediaEncSha256(mkey, mediaType, bytes) }
	}
	let sendCalls = 0
	const sentContents = []
	const sender = {
		send: async (jid, content) => {
			sendCalls += 1
			if (sendCalls === 1) {
				throw new Error('relay down')
			}

			sentContents.push(content)
			return { id: 'MSG-RETRY' }
		}
	}
	const outcome = await attempt(() =>
		sendSoundSticker(sender, '628111@s.whatsapp.net', vp8lWebP(32, 32), opusStream(), upload, { seconds: 3, ptt: true })
	)
	assert.equal(outcome.code, 'service/sound-sticker-send-failed')
	const built = outcome.err.context.builtSoundSticker
	assert.ok(built !== undefined, 'the verdict carries the built sound sticker')
	await sender.send('628111@s.whatsapp.net', built.content)
	assert.equal(sentContents.length, 1)
	assert.equal(uploads.length, 2, 'both blobs uploaded once; the retry re-uploads neither')
})

test('item 419 control: a successful sticker send returns the build', async () => {
	const upload = async (bytes) => ({
		...uploadDescriptorBase,
		fileSha256: sha(bytes),
		fileEncSha256: computeMediaEncSha256(mkey, 'sticker', bytes)
	})
	const sender = { send: async () => ({ id: 'MSG1' }) }
	const built = await sendSticker(sender, '628111@s.whatsapp.net', vp8lWebP(32, 32), upload)
	assert.equal(built.sticker.width, 32)
	assert.equal(built.sticker.height, 32)
})
