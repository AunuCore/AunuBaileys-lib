// fix320-g28.test.mjs — batch 3.0.20 group G28 (run-2733, focus 5
// media) regressions: view-once mark reads and the message-proto
// byte measure escaping raw on hostile accessors, an unparseable
// download landing slipping the final-URL guard, a disagreeing
// view-once locator pair forwarded whole to the download port, a
// corrupt degreesLatitude shadowing a valid latitude fallback, a
// raw view-once base identity the extract accepted and the store
// then refused under its own code, the media encoder publishing
// locators its own downloader rejects, and the uncapped
// jpegThumbnail byte field. Fully offline against fake ports.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { MediaService } from '../dist/esm/services/media.js'
import { inspectMediaDownload } from '../dist/esm/services/media-inspect.js'
import { buildMessageProto, parseMessageProto } from '../dist/esm/services/message-proto.js'
import { ViewOnceDownloader, extractViewOnceFromRawMessage } from '../dist/esm/services/view-once-download.js'

let unhandled = 0
process.on('unhandledRejection', () => {
	unhandled += 1
})
const tick = () => new Promise((resolve) => setTimeout(resolve, 40))

const codeOf = async (fn) => {
	try {
		await fn()
		return 'RESOLVED'
	} catch (err) {
		return err && err.code ? err.code : `NONE:${err && err.constructor ? err.constructor.name : typeof err}`
	}
}

const sha = (bytes) => new Uint8Array(createHash('sha256').update(bytes).digest())
const blob = new TextEncoder().encode('hello-media-blob')
const digest = sha(blob)
const key32 = new Uint8Array(32).fill(7)

const voMedia = (extra = {}) => ({
	url: 'https://mmg.whatsapp.net/v/t62/aaa.enc',
	directPath: '/v/t62/aaa.enc',
	mimetype: 'image/jpeg',
	fileSha256: digest,
	mediaKey: key32,
	viewOnce: true,
	...extra
})

const voMsg = (media, extra = {}) => ({
	id: 'MSG1',
	chatId: '6281281@s.whatsapp.net',
	from: '6281281@s.whatsapp.net',
	fromMe: false,
	timestamp: 1,
	content: { image: media },
	...extra
})

const imageInput = (extra = {}) => ({
	url: 'https://mmg.whatsapp.net/v/t62/aaa.enc',
	mimetype: 'image/jpeg',
	fileSha256: digest,
	mediaKey: key32,
	directPath: '/v/t62/aaa.enc',
	...extra
})

// ---------- HB-1004 addendum 159: view-once mark getters ----------

test('hb1004-add159-viewonce-mark-getter: throwing mark accessors degrade to no-mark, never raw', async () => {
	const before = unhandled
	// A non-enumerable envelope accessor slips past the store's
	// key enumeration; the media mark still carries the download.
	const nonEnumerable = voMsg(voMedia())
	Object.defineProperty(nonEnumerable, 'viewOnce', {
		get() {
			throw new Error('boom-envelope')
		}
	})
	const dl1 = new ViewOnceDownloader(async () => new Uint8Array([1, 2, 3]))
	const r1 = await dl1.downloadViewOnce(nonEnumerable)
	assert.equal(r1.type, 'image')
	assert.deepEqual([...r1.data], [1, 2, 3])

	// A prototype envelope accessor takes the same path.
	class MsgWithThrowingEnvelope {
		constructor(m) {
			Object.assign(this, m)
		}

		get viewOnce() {
			throw new Error('boom-proto-envelope')
		}
	}
	const dl2 = new ViewOnceDownloader(async () => new Uint8Array([4]))
	const r2 = await dl2.downloadViewOnce(new MsgWithThrowingEnvelope(voMsg(voMedia())))
	assert.equal(r2.type, 'image')

	// A throwing media mark with no envelope mark is a
	// structured not-view-once verdict, not the raw throw.
	class MediaWithThrowingMark {
		constructor(m) {
			Object.assign(this, m)
		}

		get viewOnce() {
			throw new Error('boom-proto-media')
		}
	}
	const bare = voMedia()
	delete bare.viewOnce
	const dl3 = new ViewOnceDownloader(async () => new Uint8Array([5]))
	assert.equal(await codeOf(() => dl3.downloadViewOnce(voMsg(new MediaWithThrowingMark(bare)))), 'runtime/not-view-once')

	// Control: an ordinary marked message still downloads.
	const dl4 = new ViewOnceDownloader(async () => new Uint8Array([6]))
	assert.equal((await dl4.downloadViewOnce(voMsg(voMedia()))).type, 'image')
	await tick()
	assert.equal(unhandled - before, 0)
})

// ---------- HB-1004 addendum 159: message-proto proxy bytes ----------

test('hb1004-add159-proto-proxy-bytes: a Proxy-wrapped view takes the structured byte verdict', () => {
	const proxyHash = new Proxy(new Uint8Array(32).fill(5), {})
	assert.equal(
		codeOfSync(() => buildMessageProto({ image: imageInput({ fileSha256: proxyHash }) })),
		'content/invalid-bytes'
	)

	// The parse side measures the same way: unmeasurable bytes
	// are the structured empty-message refusal.
	const good = buildMessageProto({ image: imageInput() })
	assert.equal(codeOfSync(() => parseMessageProto(new Proxy(good, {}))), 'content/empty-message')

	// Control: plain bytes encode and parse as before.
	assert.ok(good.length > 0)
	assert.equal(parseMessageProto(good).content.image.url, 'https://mmg.whatsapp.net/v/t62/aaa.enc')
})

const codeOfSync = (fn) => {
	try {
		fn()
		return 'RESOLVED'
	} catch (err) {
		return err && err.code ? err.code : `NONE:${err && err.constructor ? err.constructor.name : typeof err}`
	}
}

// ---------- HB-878 addendum 16: unparseable final URL ----------

test('hb878-add16-finalurl-unparseable: an unreadable landing URL is refused, not waved through', async () => {
	const port = {
		query: async () => {
			throw new Error('no iq in test')
		}
	}
	const mkFetch = (finalUrl) => async () => ({
		ok: true,
		status: 200,
		url: finalUrl,
		headers: { get: (n) => (n === 'content-length' ? String(blob.length) : null) },
		json: async () => ({}),
		arrayBuffer: async () => blob.buffer.slice(blob.byteOffset, blob.byteOffset + blob.byteLength),
		body: null
	})
	const dlReq = {
		url: 'https://mmg.whatsapp.net/v/t62/blob.enc',
		mediaType: 'image',
		fileSha256: digest,
		fileEncSha256: digest
	}

	const unreadable = new MediaService(port, undefined, { fetch: mkFetch('::not-a-url') })
	assert.equal(await codeOf(() => unreadable.downloadMedia({ ...dlReq })), 'service/download-failed')

	// Control: a parseable landing on a non-default port was
	// already refused and stays refused.
	const badPort = new MediaService(port, undefined, { fetch: mkFetch('https://mmg.whatsapp.net:8443/v/t62/blob.enc') })
	assert.equal(await codeOf(() => badPort.downloadMedia({ ...dlReq })), 'service/download-failed')

	// Control: the same-host landing still downloads.
	const good = new MediaService(port, undefined, { fetch: mkFetch('https://mmg.whatsapp.net/v/t62/blob.enc') })
	const out = await good.downloadMedia({ ...dlReq })
	assert.deepEqual([...out], [...blob])
})

// ---------- HB-878 addendum 17: view-once locator pair ----------

test('hb878-add17-viewonce-locator-pair: a disagreeing url is dropped before the port', async () => {
	let seen
	const dl = new ViewOnceDownloader(async (req) => {
		seen = req
		return new Uint8Array([1])
	})
	await dl.downloadViewOnce(voMsg(voMedia({ directPath: '/v/t62/bbb.enc' })))
	assert.equal(seen.url, undefined)
	assert.equal(seen.directPath, '/v/t62/bbb.enc')

	// Control: an agreeing pair is forwarded whole.
	let seenAgree
	const dlAgree = new ViewOnceDownloader(async (req) => {
		seenAgree = req
		return new Uint8Array([1])
	})
	await dlAgree.downloadViewOnce(voMsg(voMedia()))
	assert.equal(seenAgree.url, 'https://mmg.whatsapp.net/v/t62/aaa.enc')
	assert.equal(seenAgree.directPath, '/v/t62/aaa.enc')

	// Control: a lone url (no directPath to disagree with) is
	// still forwarded.
	let seenUrlOnly
	const dlUrlOnly = new ViewOnceDownloader(async (req) => {
		seenUrlOnly = req
		return new Uint8Array([1])
	})
	const urlOnly = voMedia()
	delete urlOnly.directPath
	await dlUrlOnly.downloadViewOnce(voMsg(urlOnly))
	assert.equal(seenUrlOnly.url, 'https://mmg.whatsapp.net/v/t62/aaa.enc')
	assert.equal(seenUrlOnly.directPath, undefined)
})

// ---------- HB-609 addendum 59: location fallback shadow ----------

test('hb609-add59-location-fallback-shadow: a corrupt degrees spelling no longer shadows the fallback', () => {
	const shadowed = inspectMediaDownload({
		locationMessage: { degreesLatitude: 'bad', latitude: 10, degreesLongitude: 'bad', longitude: 20 }
	})
	assert.equal(shadowed.status, 'ready')
	assert.deepEqual(shadowed.location, { degreesLatitude: 10, degreesLongitude: 20 })

	// Control: a valid degrees spelling still wins over the
	// fallback spelling.
	const degrees = inspectMediaDownload({
		locationMessage: { degreesLatitude: 5, latitude: 10, degreesLongitude: 6, longitude: 20 }
	})
	assert.deepEqual(degrees.location, { degreesLatitude: 5, degreesLongitude: 6 })

	// Control: both spellings corrupt stays unavailable.
	const corrupt = inspectMediaDownload({
		locationMessage: { degreesLatitude: 'bad', latitude: 'worse', degreesLongitude: 20 }
	})
	assert.equal(corrupt.status, 'unavailable')
	assert.equal(corrupt.reason, 'missing-media')
})

// ---------- HB-1018 addendum 84: raw base identity ----------

test('hb1018-add84-raw-base-identity: an empty or control-bearing base identity recovers nothing', async () => {
	const rawBytes = buildMessageProto({ image: imageInput({ viewOnce: true }) }, { viewOnce: 'v2' })
	const base = { id: 'MSG9', chatId: '6281281@s.whatsapp.net', from: '6281281@s.whatsapp.net', fromMe: false, timestamp: 1 }

	assert.equal(extractViewOnceFromRawMessage(rawBytes, { ...base, id: '' }), undefined)
	assert.equal(extractViewOnceFromRawMessage(rawBytes, { ...base, chatId: '' }), undefined)
	assert.equal(extractViewOnceFromRawMessage(rawBytes, { ...base, id: 'a b' }), undefined)
	assert.equal(extractViewOnceFromRawMessage(rawBytes, { ...base, id: 'a\u0001b' }), undefined)
	assert.equal(extractViewOnceFromRawMessage(rawBytes, { ...base, chatId: ' 6281281@s.whatsapp.net' }), undefined)

	// The raw download reports its own layer's verdict for
	// the unusable base, not the recent store's.
	const dl = new ViewOnceDownloader(async () => new Uint8Array([9]))
	assert.equal(await codeOf(() => dl.downloadViewOnceFromRaw(rawBytes, { ...base, id: '' })), 'runtime/view-once-no-media')

	// Control: a sound base still recovers and downloads.
	const recovered = extractViewOnceFromRawMessage(rawBytes, base)
	assert.equal(recovered.id, 'MSG9')
	const r = await dl.downloadViewOnceFromRaw(rawBytes, base)
	assert.equal(r.type, 'image')
})

// ---------- HB-1018 addendum 85: encoder locator domain ----------

test('hb1018-add85-encode-locator-domain: the encoder refuses locators its downloader refuses', () => {
	assert.equal(
		codeOfSync(() => buildMessageProto({ image: imageInput({ url: 'http://evil.example/x' }) })),
		'content/invalid-locator'
	)
	assert.equal(
		codeOfSync(() => buildMessageProto({ image: imageInput({ url: 'https://evil.example.test/v/t62/aaa.enc' }) })),
		'content/invalid-locator'
	)
	assert.equal(
		codeOfSync(() => buildMessageProto({ image: imageInput({ directPath: '../../etc/passwd' }) })),
		'content/invalid-locator'
	)
	assert.equal(
		codeOfSync(() => buildMessageProto({ image: imageInput({ directPath: 'v/t62/aaa.enc' }) })),
		'content/invalid-locator'
	)
	// The shared media core carries the domain to every shape.
	assert.equal(
		codeOfSync(() =>
			buildMessageProto({
				video: {
					url: 'https://mmg.whatsapp.net/v/t62/aaa.enc',
					mimetype: 'video/mp4',
					fileSha256: digest,
					// HB-1018 addendum 86 fixture amendment:
					// the downloadable media-key shape, so
					// the locator verdict is the one judged.
					mediaKey: key32,
					directPath: '/v/../etc/passwd'
				}
			})
		),
		'content/invalid-locator'
	)

	// Control: a downloadable pair encodes and its own parse
	// inspects ready.
	const bytes = buildMessageProto({ image: imageInput() })
	const inspection = inspectMediaDownload(parseMessageProto(bytes))
	assert.equal(inspection.status, 'ready')
	assert.equal(inspection.reason, 'ready')
})

// ---------- HB-982 addendum 81: jpegThumbnail cap ----------

test('hb982-add81-thumbnail-cap: an oversize jpegThumbnail refuses at the encoder', () => {
	const oversize = new Uint8Array(256 * 1024 + 1).fill(3)
	assert.equal(
		codeOfSync(() => buildMessageProto({ image: imageInput({ jpegThumbnail: oversize }) })),
		'content/invalid-bytes'
	)
	assert.equal(
		codeOfSync(() => buildMessageProto({ extendedText: { text: 'halo', jpegThumbnail: oversize } })),
		'content/invalid-bytes'
	)

	// Control: a thumbnail at the cap, a small one, and none
	// at all encode as before. Fixture amendment (fix2122):
	// the held bytes must now prove a readable JPEG frame, so
	// the controls carry a real SOI + SOF0 frame (the at-cap
	// one padded out to exactly the cap) instead of filler.
	const jpegFrame = new Uint8Array([
		0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x10, 0x00, 0x10, 0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01, 0xff, 0xd9
	])
	const atCap = new Uint8Array(256 * 1024).fill(3)
	atCap.set(jpegFrame)
	assert.ok(buildMessageProto({ image: imageInput({ jpegThumbnail: atCap }) }).length > 0)
	assert.ok(buildMessageProto({ image: imageInput({ jpegThumbnail: jpegFrame }) }).length > 0)
	assert.ok(buildMessageProto({ extendedText: { text: 'halo', jpegThumbnail: jpegFrame } }).length > 0)
	assert.ok(buildMessageProto({ image: imageInput() }).length > 0)
})
