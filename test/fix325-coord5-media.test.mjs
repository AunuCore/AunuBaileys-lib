// fix325-coord5-media.test.mjs — batch 3.0.25 COORD5 items
// 317 (HB-877 add. 19), 318 (HB-957 add. 5), 319 (HB-1073
// add. 4), 320 (HB-801 add. 12), 321 (HB-1073 add. 5).
// Trials fail without the fixes; controls pin honest inputs.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { computeMediaEncSha256, MediaService } from '../dist/esm/services/media.js'
import { computeAudioDurationSeconds, computeMediaMetadata } from '../dist/esm/services/media-inspect.js'
import { repacketizeOggOpusToCode3 } from '../dist/esm/services/ogg-opus.js'

const sha = (bytes) => new Uint8Array(createHash('sha256').update(bytes).digest())

const mediaConnResult = (hosts) => ({
	tag: 'iq',
	attrs: { type: 'result' },
	content: [{ tag: 'media_conn', attrs: { auth: 'AUTH1', ttl: '3600' }, content: hosts.map((hostname) => ({ tag: 'host', attrs: { hostname } })) }]
})

const blobResp = (blob) => ({
	ok: true,
	status: 200,
	json: async () => ({}),
	arrayBuffer: async () => blob.buffer.slice(blob.byteOffset, blob.byteOffset + blob.byteLength),
	body: null,
	headers: { get: (n) => (n === 'content-length' ? String(blob.length) : null) }
})

const streamResp = (chunks, { failAfter = false, withLength = false } = {}) => {
	let index = 0
	const reader = {
		read: async () => {
			if (index < chunks.length) {
				const value = chunks[index]
				index += 1
				return { done: false, value }
			}

			if (failAfter) {
				throw new Error('stream reset')
			}

			return { done: true, value: undefined }
		},
		cancel: async () => {}
	}
	return {
		ok: true,
		status: 200,
		json: async () => ({}),
		arrayBuffer: async () => new ArrayBuffer(0),
		body: { getReader: () => reader },
		headers: { get: (n) => (withLength && n === 'content-length' ? String(chunks.reduce((sum, c) => sum + c.length, 0)) : null) }
	}
}

const plainReq = (blob, extra = {}) => {
	const h = sha(blob)
	return { mediaType: 'image', fileSha256: h, fileEncSha256: h, ...extra }
}

const blob74 = () => Uint8Array.from({ length: 74 }, (_, i) => (i * 7 + 3) % 251)

// ---- item 317: unproven completeness fails over ------------------------------------------

test('item 317: a 416 resume without any reported total fails over to the healthy host', async () => {
	const blob = blob74()
	const fetchedHosts = []
	const svc = new MediaService(
		{ query: async () => mediaConnResult(['mmg.whatsapp.net', 'mmg2.whatsapp.net']) },
		undefined,
		{
			fetch: async (url, init) => {
				fetchedHosts.push(new URL(url).hostname)
				if (url.includes('mmg2.whatsapp.net')) {
					return blobResp(blob)
				}

				const range = init?.headers?.Range ?? null
				if (range === null) {
					// Partial body, no total ever reported, then the stream dies.
					return streamResp([blob.subarray(0, 30)], { failAfter: true })
				}

				return {
					ok: false,
					status: 416,
					json: async () => ({}),
					arrayBuffer: async () => new ArrayBuffer(0),
					body: null,
					headers: { get: () => null }
				}
			},
			timeoutMs: 5000
		}
	)
	const out = await svc.downloadMedia(plainReq(blob, { directPath: '/v/c5-317a' }))
	assert.deepEqual(out, blob)
	assert.ok(fetchedHosts.includes('mmg2.whatsapp.net'), `fetched ${fetchedHosts}`)
	svc.dispose()
})

test('item 317: a clean-EOF truncated body without a total fails over', async () => {
	const blob = blob74()
	const fetchedHosts = []
	const svc = new MediaService(
		{ query: async () => mediaConnResult(['mmg.whatsapp.net', 'mmg2.whatsapp.net']) },
		undefined,
		{
			fetch: async (url) => {
				fetchedHosts.push(new URL(url).hostname)
				if (url.includes('mmg2.whatsapp.net')) {
					return blobResp(blob)
				}

				// Clean EOF after 30 bytes, no content-length anywhere.
				return streamResp([blob.subarray(0, 30)])
			},
			timeoutMs: 5000
		}
	)
	const out = await svc.downloadMedia(plainReq(blob, { directPath: '/v/c5-317b' }))
	assert.deepEqual(out, blob)
	assert.ok(fetchedHosts.includes('mmg2.whatsapp.net'), `fetched ${fetchedHosts}`)
	svc.dispose()
})

test('item 317 control: a complete body without a total still serves from the first host', async () => {
	const blob = blob74()
	const fetchedHosts = []
	const svc = new MediaService({ query: async () => mediaConnResult(['mmg.whatsapp.net', 'mmg2.whatsapp.net']) }, undefined, {
		fetch: async (url) => {
			fetchedHosts.push(new URL(url).hostname)
			return streamResp([blob])
		},
		timeoutMs: 5000
	})
	const out = await svc.downloadMedia(plainReq(blob, { directPath: '/v/c5-317c' }))
	assert.deepEqual(out, blob)
	assert.deepEqual(fetchedHosts, ['mmg.whatsapp.net'])
	svc.dispose()
})

test('item 317 control: a genuinely corrupt blob still fails on every host', async () => {
	const blob = blob74()
	const corrupt = new Uint8Array(blob)
	corrupt[0] ^= 0xff
	const svc = new MediaService({ query: async () => mediaConnResult(['mmg.whatsapp.net', 'mmg2.whatsapp.net']) }, undefined, {
		fetch: async () => streamResp([corrupt], { withLength: true }),
		timeoutMs: 5000
	})
	await assert.rejects(
		() => svc.downloadMedia(plainReq(blob, { directPath: '/v/c5-317d' })),
		(err) => err && err.code === 'service/media-hash-mismatch'
	)
	svc.dispose()
})

// ---- item 318: computeMediaEncSha256 input gate -------------------------------------------

const goodKey = () => new Uint8Array(32).fill(7)

test('item 318: computeMediaEncSha256 refuses garbage inputs with the structured verdict', () => {
	const plain = new Uint8Array([1, 2, 3, 4])
	const bad = [
		['toString type', () => computeMediaEncSha256(goodKey(), 'toString', plain)],
		['__proto__ type', () => computeMediaEncSha256(goodKey(), '__proto__', plain)],
		['bogus type', () => computeMediaEncSha256(goodKey(), 'bogus', plain)],
		['16-byte key', () => computeMediaEncSha256(new Uint8Array(16), 'image', plain)],
		['1-byte key', () => computeMediaEncSha256(new Uint8Array(1), 'image', plain)],
		['string key', () => computeMediaEncSha256('x'.repeat(32), 'image', plain)],
		['string plaintext', () => computeMediaEncSha256(goodKey(), 'image', 'hello')],
		['empty plaintext', () => computeMediaEncSha256(goodKey(), 'image', new Uint8Array(0))],
		['null plaintext', () => computeMediaEncSha256(goodKey(), 'image', null)],
		['null key', () => computeMediaEncSha256(null, 'image', plain)]
	]
	for (const [label, run] of bad) {
		assert.throws(run, (err) => err && err.code === 'service/invalid-request', label)
	}
})

test('item 318 control: a well-formed call still hashes', () => {
	const out = computeMediaEncSha256(goodKey(), 'image', new Uint8Array([1, 2, 3, 4]))
	assert.equal(out.length, 32)
})

// ---- item 319: MP3 mid-stream resync --------------------------------------------------------

const mp3Frame = () => {
	// MPEG1 Layer III, 128 kbps, 44100 Hz, no padding: header 0xFFFB9000, 417 bytes.
	const frame = new Uint8Array(417)
	frame[0] = 0xff
	frame[1] = 0xfb
	frame[2] = 0x90
	frame[3] = 0x00
	return frame
}

const mp3Seconds = (bytes) => computeAudioDurationSeconds(bytes)

test('item 319: junk between MP3 frames does not truncate the duration', () => {
	const frames = Array.from({ length: 12 }, () => mp3Frame())
	const whole = new Uint8Array(frames.reduce((sum, f) => sum + f.length, 0))
	let at = 0
	for (const frame of frames) {
		whole.set(frame, at)
		at += frame.length
	}

	const expected = mp3Seconds(whole)
	assert.ok(expected !== undefined && expected > 0, 'control duration present')

	const junked = new Uint8Array(whole.length + 200)
	junked.set(whole.subarray(0, 417 * 2), 0)
	junked.set(whole.subarray(417 * 2), 417 * 2 + 200)
	assert.equal(mp3Seconds(junked), expected, 'mid-stream junk is skipped, not a truncation')
})

test('item 319: an ID3v2 tag between MP3 frames does not truncate the duration', () => {
	const frames = Array.from({ length: 12 }, () => mp3Frame())
	const whole = new Uint8Array(frames.reduce((sum, f) => sum + f.length, 0))
	let at = 0
	for (const frame of frames) {
		whole.set(frame, at)
		at += frame.length
	}

	const expected = mp3Seconds(whole)
	const tag = new Uint8Array([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00])
	const junked = new Uint8Array(whole.length + tag.length)
	junked.set(whole.subarray(0, 417 * 2), 0)
	junked.set(tag, 417 * 2)
	junked.set(whole.subarray(417 * 2), 417 * 2 + tag.length)
	assert.equal(mp3Seconds(junked), expected)
})

test('item 319 control: junk before the first frame still resyncs', () => {
	const frames = Array.from({ length: 12 }, () => mp3Frame())
	const whole = new Uint8Array(frames.reduce((sum, f) => sum + f.length, 0))
	let at = 0
	for (const frame of frames) {
		whole.set(frame, at)
		at += frame.length
	}

	const expected = mp3Seconds(whole)
	const junked = new Uint8Array(whole.length + 50)
	junked.set(whole, 50)
	assert.equal(mp3Seconds(junked), expected)
})

// ---- item 320: ogg untouched copy -------------------------------------------------------------

test('item 320: the untouched path returns a copy, not the caller buffer', () => {
	const input = new Uint8Array([1, 2, 3, 4, 5])
	const out = repacketizeOggOpusToCode3(input)
	assert.deepEqual(out, input)
	assert.notEqual(out, input, 'result must not alias the input buffer')
	out[0] = 99
	assert.equal(input[0], 1, 'mutating the result leaves the input intact')
})

// ---- item 321: MP4 first-complete metadata ------------------------------------------------------

const mp4Box = (type, payload) => {
	const box = new Uint8Array(8 + payload.length)
	const view = new DataView(box.buffer)
	view.setUint32(0, box.length)
	box.set(new TextEncoder().encode(type), 4)
	box.set(payload, 8)
	return box
}

const mvhdPayload = (version, timescale, duration) => {
	if (version === 1) {
		const payload = new Uint8Array(32)
		payload[0] = 1
		const view = new DataView(payload.buffer)
		view.setUint32(20, timescale)
		view.setBigUint64(24, BigInt(duration))
		return payload
	}

	const payload = new Uint8Array(20)
	payload[0] = version
	const view = new DataView(payload.buffer)
	view.setUint32(12, timescale)
	view.setUint32(16, duration)
	return payload
}

const tkhdPayload = (width, height, truncate = false) => {
	// HB-1073 addendum 10: standard v0 layout (84-byte
	// payload, width/height at 76/80).
	const payload = new Uint8Array(truncate ? 40 : 84)
	payload[0] = 0
	payload[3] = 1 // track_enabled (HB-1073 add. 17)
	const view = new DataView(payload.buffer)
	if (!truncate) {
		view.setUint32(76, width << 16)
		view.setUint32(80, height << 16)
	}

	return payload
}

const mp4File = (moovChildren) => {
	const moovPayload = new Uint8Array(moovChildren.reduce((sum, c) => sum + c.length, 0))
	let at = 0
	for (const child of moovChildren) {
		moovPayload.set(child, at)
		at += child.length
	}

	const ftyp = mp4Box('ftyp', new TextEncoder().encode('isom0000isom'))
	const moov = mp4Box('moov', moovPayload)
	const file = new Uint8Array(ftyp.length + moov.length)
	file.set(ftyp, 0)
	file.set(moov, ftyp.length)
	return file
}

test('item 321: a later broken mvhd does not erase a good duration', () => {
	const file = mp4File([mp4Box('mvhd', mvhdPayload(0, 1000, 5000)), mp4Box('mvhd', mvhdPayload(9, 1000, 9000))])
	const info = computeMediaMetadata(file)
	assert.equal(info?.seconds, 5)
})

test('item 321: a later truncated tkhd does not erase good dimensions', () => {
	const good = mp4Box('tkhd', tkhdPayload(640, 480))
	const broken = mp4Box('tkhd', tkhdPayload(0, 0, true))
	const trakPayload = new Uint8Array(good.length + broken.length)
	trakPayload.set(good, 0)
	trakPayload.set(broken, good.length)
	const file = mp4File([mp4Box('mvhd', mvhdPayload(0, 1000, 5000)), mp4Box('trak', trakPayload)])
	const info = computeMediaMetadata(file)
	assert.equal(info?.width, 640)
	assert.equal(info?.height, 480)
})

test('item 321 control: a single good mvhd/tkhd still reports', () => {
	const file = mp4File([mp4Box('mvhd', mvhdPayload(0, 1000, 5000)), mp4Box('trak', mp4Box('tkhd', tkhdPayload(640, 480)))])
	const info = computeMediaMetadata(file)
	assert.equal(info?.seconds, 5)
	assert.equal(info?.width, 640)
	assert.equal(info?.height, 480)
})
