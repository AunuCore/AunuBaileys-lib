// fix320-g43a.test.mjs — batch 3.0.20 group G43a (run-2747,
// focus 5 media upload/download) regressions:
//
//   HB-801 addendum 4 (item 608): the Ogg/Opus parser never
//   validated stream shape — CRC, page sequence, BOS/EOS and
//   continuation flags, the version byte and the OpusHead
//   minimum all passed, so a corrupt stream was declared
//   complete and regrouped into a "valid" code-3 stream.
//   HB-853 addendum 5 (item 609): view-once credentials were
//   judged on any candidate, not the selected marked one —
//   a complete unmarked slot shadowed a marked slot without
//   credentials, evicted the good recent copy and skipped
//   credential recovery.
//   HB-676 addendum 89 (item 610): a malformed stream reader
//   (getReader answering null, no read, a synchronously
//   throwing read) escaped raw — downloads burned the whole
//   resume budget and uploads masqueraded as a host outage.
//   HB-676 addendum 90 (item 611): PhotoReactions send-port
//   failures escaped raw with no structured code.
//   HB-876 addendum 4 (item 612): the serving-host cap missed
//   an explicit redirect when the fetch reported no
//   response.url — the blob was charged the first host's
//   limit, not the serving host's.
//   HB-877 addendum 13 (item 613): a resume 416 after the
//   stream failed on the final byte with no total ever
//   reported discarded the complete held blob.
//
// Trials mirror the run-2747 hunt probe facets and fail
// without their fix; controls pin the behaviour that must
// not change. Fully offline against fake ports.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { MediaService } from '../dist/esm/services/media.js'
import { parseOggOpusPackets, repacketizeOggOpusToCode3 } from '../dist/esm/services/ogg-opus.js'
import { PhotoReactions } from '../dist/esm/services/photo-reactions.js'
import { ViewOnceDownloader, hasUsableMediaCredentials, isSufficientStoredMessage } from '../dist/esm/services/view-once-download.js'

const hasCode = (code) => (err) => err instanceof KernelError && err.code === code
const sha = (bytes) => new Uint8Array(createHash('sha256').update(bytes).digest())
const KEY32 = new Uint8Array(32).fill(7)

// ---- HB-801 addendum 4: Ogg/Opus stream shape --------------------------------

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

const oggPage = (headerType, granule, serial, sequence, packet, version = 0) => {
	const segments = []
	let remaining = packet.length
	while (remaining >= 255) {
		segments.push(255)
		remaining -= 255
	}

	segments.push(remaining)
	const page = new Uint8Array(27 + segments.length + packet.length)
	page.set([0x4f, 0x67, 0x67, 0x53], 0)
	page[4] = version
	page[5] = headerType
	const view = new DataView(page.buffer)
	view.setBigUint64(6, BigInt(granule), true)
	view.setUint32(14, serial >>> 0, true)
	view.setUint32(18, sequence >>> 0, true)
	page[26] = segments.length
	page.set(segments, 27)
	page.set(packet, 27 + segments.length)
	view.setUint32(22, oggCrc(page), true)
	return page
}

const oggRawPage = (headerType, granule, serial, sequence, segments, data) => {
	const page = new Uint8Array(27 + segments.length + data.length)
	page.set([0x4f, 0x67, 0x67, 0x53], 0)
	page[5] = headerType
	const view = new DataView(page.buffer)
	view.setBigUint64(6, BigInt(granule), true)
	view.setUint32(14, serial >>> 0, true)
	view.setUint32(18, sequence >>> 0, true)
	page[26] = segments.length
	page.set(segments, 27)
	page.set(data, 27 + segments.length)
	view.setUint32(22, oggCrc(page), true)
	return page
}

const opusHead = (truncate = false) => {
	const head = new Uint8Array(truncate ? 12 : 19)
	head.set([...'OpusHead'].map((c) => c.charCodeAt(0)), 0)
	head[8] = 1
	head[9] = 1
	head[10] = 0x38
	head[11] = 0x01
	if (!truncate) {
		new DataView(head.buffer).setUint32(12, 48000, true)
	}

	return head
}

const opusTags = new Uint8Array([...'OpusTags'].map((c) => c.charCodeAt(0)).concat([0, 0, 0, 0, 0, 0, 0, 0]))
const audioPacket = (n) => new Uint8Array([8, n, n + 1, n + 2])

const concatBytes = (parts) => {
	const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0))
	let offset = 0
	for (const part of parts) {
		out.set(part, offset)
		offset += part.length
	}

	return out
}

const oggStream = ({ seqGap = false, stripEos = false, stripBos = false, contFlag = false, truncHead = false, version = 0, eosMid = false, bosMid = false } = {}) =>
	concatBytes([
		oggPage(stripBos ? 0x00 : 0x02, 0, 42, 0, opusHead(truncHead), version),
		oggPage((contFlag ? 0x01 : 0x00) | (eosMid ? 0x04 : 0x00) | (bosMid ? 0x02 : 0x00), 0, 42, seqGap ? 7 : 1, opusTags),
		oggPage(0x00, 312 + 960, 42, seqGap ? 8 : 2, audioPacket(1)),
		oggPage(stripEos ? 0x00 : 0x04, 312 + 1920, 42, seqGap ? 9 : 3, audioPacket(4))
	])

test('HB-801 addendum 4: a malformed Ogg/Opus stream shape is not complete and stays untouched', () => {
	const good = oggStream()
	const parsedGood = parseOggOpusPackets(good)
	assert.equal(parsedGood.complete, true, 'control: the well-formed stream is complete')
	assert.equal(parsedGood.packets.length, 4)
	assert.equal(parsedGood.preSkip, 312)
	const regrouped = repacketizeOggOpusToCode3(good)
	assert.notEqual(regrouped.length, good.length, 'control: the well-formed stream regroups')
	assert.equal(parseOggOpusPackets(regrouped).complete, true, 'control: the regrouped stream is itself well-formed')

	const crcBad = new Uint8Array(good)
	crcBad[crcBad.length - 2] ^= 0xff
	assert.equal(parseOggOpusPackets(crcBad).complete, false, 'a flipped audio byte breaks the page CRC')
	// HB-801 add. 12: untouched bytes, but never the caller's
	// own buffer — identity would alias the input.
	const crcOut = repacketizeOggOpusToCode3(crcBad)
	assert.deepEqual(crcOut, crcBad, 'the CRC-broken stream is returned untouched')
	assert.notEqual(crcOut, crcBad, 'the untouched return is a copy, not the caller buffer')

	for (const [label, opts] of [
		['seqGap', { seqGap: true }],
		['noEos', { stripEos: true }],
		['noBos', { stripBos: true }],
		['contFlag', { contFlag: true }],
		['truncHead', { truncHead: true }],
		['version', { version: 1 }],
		['eosMid', { eosMid: true }],
		['bosMid', { bosMid: true }]
	]) {
		const stream = oggStream(opts)
		assert.equal(parseOggOpusPackets(stream).complete, false, `${label} is not a complete stream`)
		// HB-801 add. 12: untouched bytes as a copy.
		const out = repacketizeOggOpusToCode3(stream)
		assert.deepEqual(out, stream, `${label} stays untouched`)
		assert.notEqual(out, stream, `${label} returns a copy`)
	}

	assert.equal(parseOggOpusPackets(oggStream({ truncHead: true })).preSkip, 0, 'a truncated OpusHead reports no pre-skip')

	// A packet split across pages: the second page must carry
	// the continuation flag, and with it the stream is whole.
	const splitPacket = new Uint8Array(301)
	splitPacket[0] = 8
	const splitStream = (secondHeader) =>
		concatBytes([
			oggPage(0x02, 0, 42, 0, opusHead()),
			oggPage(0x00, 0, 42, 1, opusTags),
			oggRawPage(0x00, -1, 42, 2, [255], splitPacket.subarray(0, 255)),
			oggRawPage(secondHeader, 312 + 960, 42, 3, [46], splitPacket.subarray(255))
		])
	assert.equal(parseOggOpusPackets(splitStream(0x05)).complete, true, 'control: a flagged continuation completes the packet')
	assert.equal(parseOggOpusPackets(splitStream(0x04)).complete, false, 'an unflagged continuation is not complete')
	assert.equal(parseOggOpusPackets(splitStream(0x05)).packets.length, 3)

	// Controls from addendum 3 stand: a truncated tail and an
	// empty input keep their established verdicts.
	assert.equal(parseOggOpusPackets(good.slice(0, good.length - 3)).complete, false)
	assert.deepEqual(parseOggOpusPackets(new Uint8Array(0)), { packets: [], serial: 0, preSkip: 0, complete: true })
})

// ---- HB-853 addendum 5: selected-candidate credentials ------------------------

const PEER = '628111@s.whatsapp.net'
const viewOnceMsg = (content, extra = {}) => ({ id: 'M1', chatId: PEER, from: PEER, fromMe: false, timestamp: 1, content, ...extra })

test('HB-853 addendum 5: credentials are judged on the selected marked candidate', async () => {
	const good = viewOnceMsg({ image: { url: 'https://mmg.whatsapp.net/v/i1', mediaKey: KEY32, viewOnce: true } })
	const bad = viewOnceMsg({
		image: { url: 'https://mmg.whatsapp.net/v/i1', viewOnce: true },
		video: { url: 'https://mmg.whatsapp.net/v/v1', mediaKey: KEY32 }
	})
	const bad2 = viewOnceMsg({ image: { url: 'https://mmg.whatsapp.net/v/i1', viewOnce: true } })

	assert.equal(hasUsableMediaCredentials(bad), false, 'the marked image carries no key; the unmarked video does not count')
	assert.equal(isSufficientStoredMessage(bad), false)
	assert.equal(hasUsableMediaCredentials(good), true, 'control: the complete marked image is usable')
	assert.equal(isSufficientStoredMessage(good), true)
	assert.equal(hasUsableMediaCredentials(bad2), false, 'control: a lone keyless marked image is unusable')

	// Controls from HB-633 addendum 9: a complete marked video
	// is the selected candidate behind an unmarked image, and
	// an envelope mark selects the credentialed candidate.
	const markedVideo = viewOnceMsg({
		image: { url: 'https://mmg.whatsapp.net/v/i1', mediaKey: KEY32 },
		video: { url: 'https://mmg.whatsapp.net/v/v1', mediaKey: KEY32, viewOnce: true }
	})
	assert.equal(hasUsableMediaCredentials(markedVideo), true, 'the selected marked video is credentialed')
	const envelopeMarked = viewOnceMsg({ image: {}, video: { url: 'https://mmg.whatsapp.net/v/v1', mediaKey: KEY32 } }, { viewOnce: 'v2' })
	assert.equal(hasUsableMediaCredentials(envelopeMarked), true, 'the envelope mark selects the credentialed candidate')

	// The mixed copy neither evicts the good recent copy nor
	// skips recovery: it downloads the recovered image.
	let downloads = 0
	const downloader = new ViewOnceDownloader(async () => {
		downloads += 1
		return new Uint8Array([1, 2, 3])
	})
	const first = await downloader.downloadViewOnce(good)
	assert.equal(first.type, 'image')
	assert.equal(downloads, 1)
	const recovered = await downloader.downloadViewOnce(bad)
	assert.equal(recovered.type, 'image', 'the mixed copy recovers the marked image credentials')
	assert.equal(downloads, 2)
	const stillThere = await downloader.downloadViewOnce(bad2)
	assert.equal(stillThere.type, 'image', 'the good recent copy survived the mixed copy')
	assert.equal(downloads, 3)

	// The sufficiency gate re-fetches the mixed copy instead
	// of hydrating it as whole.
	let refetches = 0
	const refetching = new ViewOnceDownloader(async () => new Uint8Array([4, 5, 6]), {
		getMessage: async () => {
			refetches += 1
			return good
		}
	})
	const refetched = await refetching.downloadViewOnce(bad)
	assert.equal(refetched.type, 'image')
	assert.ok(refetches >= 1, 'the insufficient mixed copy is re-fetched')
})

// ---- MediaService harness ------------------------------------------------------

const mediaConnResult = (hosts) => ({
	tag: 'iq',
	attrs: { type: 'result' },
	content: [
		{
			tag: 'media_conn',
			attrs: { auth: 'AUTH1', ttl: '3600' },
			content: hosts.map(([hostname, limit]) => ({
				tag: 'host',
				attrs: { hostname, ...(limit !== undefined ? { maxContentLengthBytes: String(limit) } : {}) }
			}))
		}
	]
})

const mkMedia = (fetchFn, hosts = [['mmg.whatsapp.net', undefined]]) =>
	new MediaService({ query: async () => mediaConnResult(hosts) }, undefined, { fetch: fetchFn, timeoutMs: 5000 })

const respOf = (blob, extra = {}) => ({
	ok: true,
	status: 200,
	json: async () => ({}),
	arrayBuffer: async () => blob.buffer.slice(blob.byteOffset, blob.byteOffset + blob.byteLength),
	body: null,
	headers: { get: (name) => (name === 'content-length' ? String(blob.length) : null) },
	...extra
})

const plainReq = (blob, url) => {
	const hash = sha(blob)
	return { url, mediaType: 'image', fileSha256: hash, fileEncSha256: hash }
}

const streamResp = (chunks, { total, failAfter = false, status = 200, range } = {}) => {
	let reads = 0
	return {
		ok: status >= 200 && status < 300,
		status,
		json: async () => ({}),
		arrayBuffer: async () => new ArrayBuffer(0),
		body: {
			getReader: () => ({
				read: async () => {
					reads += 1
					if (reads <= chunks.length) {
						return { done: false, value: chunks[reads - 1] }
					}

					if (failAfter) {
						throw new Error('reset')
					}

					return { done: true }
				},
				cancel() {}
			})
		},
		headers: {
			get: (name) => {
				if (name === 'content-length') {
					return total !== undefined ? String(total) : null
				}

				if (name === 'content-range') {
					return range ?? null
				}

				return null
			}
		}
	}
}

const httpErrorResp = (status) => ({
	ok: false,
	status,
	json: async () => ({}),
	arrayBuffer: async () => new ArrayBuffer(0),
	body: { cancel() {} },
	headers: { get: () => null }
})

// ---- HB-676 addendum 89: malformed reader shape --------------------------------

test('HB-676 addendum 89: a malformed stream reader is refused at once, without burning resume', async () => {
	const blob = new Uint8Array(50).fill(3)
	const throwingReadReader = {}
	Object.defineProperty(throwingReadReader, 'read', {
		get() {
			throw new Error('read getter boom')
		}
	})

	for (const [label, reader] of [
		['nullReader', null],
		['noRead', {}],
		['syncRead', { read() { throw new Error('read boom') }, cancel() {} }],
		['readGetter', throwingReadReader]
	]) {
		let fetches = 0
		const svc = mkMedia(async () => {
			fetches += 1
			return respOf(blob, { body: { getReader: () => reader } })
		})
		await assert.rejects(
			() => svc.downloadMedia(plainReq(blob, 'https://mmg.whatsapp.net/v/b1')),
			hasCode('service/invalid-response'),
			`${label} is a structured refusal`
		)
		assert.equal(fetches, 1, `${label} burns no resume fetches`)
	}

	for (const [label, reader] of [
		['uploadNullReader', null],
		['uploadSyncRead', { read() { throw new Error('read boom') }, cancel() {} }]
	]) {
		let fetches = 0
		const svc = mkMedia(async () => {
			fetches += 1
			return respOf(blob, { body: { getReader: () => reader } })
		})
		await assert.rejects(
			() => svc.uploadMedia(new Uint8Array([1, 2, 3]), { mediaType: 'image' }),
			hasCode('service/invalid-response'),
			`${label} is not masked as a host outage`
		)
		assert.equal(fetches, 1, `${label} is terminal on the first host`)
	}

	// Control: an asynchronously rejecting read is a genuine
	// mid-stream failure — the partial bytes resume and the
	// download completes.
	const whole = new Uint8Array(40).fill(5)
	let fetches = 0
	const svc = mkMedia(async (url, init) => {
		fetches += 1
		if (init.headers?.Range) {
			return streamResp([whole.subarray(20)], { status: 206, range: 'bytes 20-39/40', total: 20 })
		}

		return streamResp([whole.subarray(0, 20)], { failAfter: true })
	})
	const got = await svc.downloadMedia(plainReq(whole, 'https://mmg.whatsapp.net/v/b1'))
	assert.deepEqual(got, whole)
	assert.equal(fetches, 2, 'the async stream failure resumed exactly once')

	// Control: the arrayBuffer path is untouched.
	let controlFetches = 0
	const controlSvc = mkMedia(async () => {
		controlFetches += 1
		return respOf(blob)
	})
	assert.deepEqual(await controlSvc.downloadMedia(plainReq(blob, 'https://mmg.whatsapp.net/v/b1')), blob)
	assert.equal(controlFetches, 1)
})

// ---- HB-676 addendum 90: PhotoReactions send-port wrap -------------------------

const webpChunk = (fourCC, data) => {
	const out = new Uint8Array(8 + data.length + (data.length % 2))
	out.set([...fourCC].map((c) => c.charCodeAt(0)), 0)
	new DataView(out.buffer).setUint32(4, data.length, true)
	out.set(data, 8)
	return out
}

const webpOf = (chunks) => {
	const body = chunks.reduce((sum, c) => sum + c.length, 0)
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

const vp8l = (width, height) => {
	const data = new Uint8Array(15)
	data[0] = 0x2f
	new DataView(data.buffer).setUint32(1, ((width - 1) | ((height - 1) << 14)) >>> 0, true)
	return webpChunk('VP8L', data)
}

const WEBP = webpOf([vp8l(10, 12)])

const mkPhotoReactions = (over = {}) => {
	const state = { uploads: 0, sends: [] }
	const reactions = new PhotoReactions({
		upload:
			over.upload ??
			(async (bytes) => {
				state.uploads += 1
				return { url: 'https://mmg.whatsapp.net/v/s1', directPath: '/v/s1', mimetype: 'image/webp', fileSha256: sha(bytes), mediaKey: KEY32 }
			}),
		send:
			over.send ??
			(async (chat) => {
				state.sends.push(chat)
			}),
		sleep: async () => {}
	})
	return { reactions, state }
}

test('HB-676 addendum 90: PhotoReactions send-port failures carry a structured code', async () => {
	const syncThrow = mkPhotoReactions({
		send: () => {
			throw new Error('send boom')
		}
	})
	await assert.rejects(
		() => syncThrow.reactions.sendStickerReaction({ chat: PEER, id: 'M1' }, WEBP),
		(err) => err instanceof KernelError && err.code === 'service/photo-reaction-send-failed' && err.context?.reason === 'send boom'
	)
	assert.equal(syncThrow.state.uploads, 1)

	const asyncReject = mkPhotoReactions({
		send: async () => {
			throw new Error('send reject')
		}
	})
	await assert.rejects(
		() => asyncReject.reactions.sendStickerReaction({ chat: PEER, id: 'M1' }, WEBP),
		hasCode('service/photo-reaction-send-failed')
	)

	// A structured port failure keeps its own code.
	const structured = mkPhotoReactions({
		send: async () => {
			throw new KernelError('service/custom-send', 'the send port refused', {})
		}
	})
	await assert.rejects(
		() => structured.reactions.sendStickerReaction({ chat: PEER, id: 'M1' }, WEBP),
		hasCode('service/custom-send')
	)

	// Controls: the upload wrap stands, and a working send
	// port sends.
	const uploadReject = mkPhotoReactions({
		upload: async () => {
			throw new Error('up boom')
		}
	})
	await assert.rejects(
		() => uploadReject.reactions.sendStickerReaction({ chat: PEER, id: 'M1' }, WEBP),
		hasCode('service/sticker-upload-failed')
	)
	const working = mkPhotoReactions()
	assert.equal(await working.reactions.sendStickerReaction({ chat: PEER, id: 'M1' }, WEBP), 1)
	assert.deepEqual(working.state.sends, [PEER])
})

// ---- HB-876 addendum 4: redirect serving-host cap ------------------------------

test('HB-876 addendum 4: an explicit redirect charges the serving host cap without response.url', async () => {
	const blob = new Uint8Array(50).fill(9)
	const mkRedirectFetch = (reportUrl) => {
		let fetches = 0
		const fn = async (url) => {
			fetches += 1
			if (url.includes('a1.whatsapp.net')) {
				return {
					ok: false,
					status: 307,
					json: async () => ({}),
					arrayBuffer: async () => new ArrayBuffer(0),
					body: { cancel() {} },
					headers: { get: (name) => (name === 'location' ? 'https://b1.whatsapp.net/v/b1' : null) }
				}
			}

			return respOf(blob, reportUrl ? { url: 'https://b1.whatsapp.net/v/b1' } : {})
		}
		return { fn, count: () => fetches }
	}

	// First host roomy (1000), serving host tight (10): the
	// serving limit binds even when response.url is absent.
	const tight = mkRedirectFetch(false)
	const tightSvc = mkMedia(tight.fn, [['a1.whatsapp.net', 1000], ['b1.whatsapp.net', 10]])
	await tightSvc.refreshMediaConn(true)
	await assert.rejects(
		() => tightSvc.downloadMedia(plainReq(blob, 'https://a1.whatsapp.net/v/b1')),
		hasCode('service/media-too-large')
	)
	assert.equal(tight.count(), 4, 'the verdict is retried once under a refreshed connection, like the reported-url control')

	// First host tight (10), serving host roomy (1000): no
	// false oversize verdict.
	const roomy = mkRedirectFetch(false)
	const roomySvc = mkMedia(roomy.fn, [['a1.whatsapp.net', 10], ['b1.whatsapp.net', 1000]])
	await roomySvc.refreshMediaConn(true)
	assert.deepEqual(await roomySvc.downloadMedia(plainReq(blob, 'https://a1.whatsapp.net/v/b1')), blob)
	assert.equal(roomy.count(), 2)

	// Controls: a reported response.url keeps its verdicts.
	const tightUrl = mkRedirectFetch(true)
	const tightUrlSvc = mkMedia(tightUrl.fn, [['a1.whatsapp.net', 1000], ['b1.whatsapp.net', 10]])
	await tightUrlSvc.refreshMediaConn(true)
	await assert.rejects(
		() => tightUrlSvc.downloadMedia(plainReq(blob, 'https://a1.whatsapp.net/v/b1')),
		hasCode('service/media-too-large')
	)
	const roomyUrl = mkRedirectFetch(true)
	const roomyUrlSvc = mkMedia(roomyUrl.fn, [['a1.whatsapp.net', 10], ['b1.whatsapp.net', 1000]])
	await roomyUrlSvc.refreshMediaConn(true)
	assert.deepEqual(await roomyUrlSvc.downloadMedia(plainReq(blob, 'https://a1.whatsapp.net/v/b1')), blob)
})

// ---- HB-877 addendum 13: resume 416 held bytes ---------------------------------

test('HB-877 addendum 13: a resume 416 returns the held bytes for downstream judgement', async () => {
	const blob = new Uint8Array(40).fill(5)

	// No total was ever reported: the stream fails after the
	// final byte, the resume asks past the end and the host
	// correctly answers 416.
	let fetches = 0
	const ranges = []
	const svc = mkMedia(async (url, init) => {
		fetches += 1
		ranges.push(init.headers?.Range ?? null)
		if (init.headers?.Range) {
			return httpErrorResp(416)
		}

		return streamResp([blob], { failAfter: true })
	})
	assert.deepEqual(await svc.downloadMedia(plainReq(blob, 'https://mmg.whatsapp.net/v/b1')), blob)
	assert.equal(fetches, 2)
	assert.deepEqual(ranges, [null, 'bytes=40-'])

	// Control (addendum 9): with a reported total the held
	// bytes complete the download in one fetch.
	let controlFetches = 0
	const controlSvc = mkMedia(async () => {
		controlFetches += 1
		return streamResp([blob], { total: blob.length, failAfter: true })
	})
	assert.deepEqual(await controlSvc.downloadMedia(plainReq(blob, 'https://mmg.whatsapp.net/v/b1')), blob)
	assert.equal(controlFetches, 1)

	// A 416 on the first attempt holds nothing and stays an
	// HTTP failure.
	let firstFetches = 0
	const firstSvc = mkMedia(async () => {
		firstFetches += 1
		return httpErrorResp(416)
	})
	await assert.rejects(
		() => firstSvc.downloadMedia(plainReq(blob, 'https://mmg.whatsapp.net/v/b1')),
		hasCode('service/download-failed')
	)
	assert.equal(firstFetches, 1)

	// Held bytes are judged downstream, not claimed whole.
	// HB-877 add. 19 supersedes the terminal judgement here:
	// no total was ever proven, so completeness is unproven
	// and a hash failure on the held bytes is the host's
	// possible truncation, not a blob verdict — it fails
	// over (download-failed) instead of condemning the blob.
	// A genuinely corrupt blob still fails on every host.
	const wrong = new Uint8Array(40).fill(9)
	const wrongSvc = mkMedia(async (url, init) => (init.headers?.Range ? httpErrorResp(416) : streamResp([wrong], { failAfter: true })))
	await assert.rejects(
		() => wrongSvc.downloadMedia(plainReq(blob, 'https://mmg.whatsapp.net/v/b1')),
		hasCode('service/download-failed')
	)
	const shortSvc = mkMedia(async (url, init) =>
		init.headers?.Range ? httpErrorResp(416) : streamResp([blob.subarray(0, 20)], { failAfter: true })
	)
	await assert.rejects(
		() => shortSvc.downloadMedia(plainReq(blob, 'https://mmg.whatsapp.net/v/b1')),
		hasCode('service/download-failed')
	)
})
