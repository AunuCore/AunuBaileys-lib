// Fix 3.0.5 catch-up regression tests for the deferred feature
// deltas: D-1709-A (view-once credential recovery from raw bytes +
// recent-message LRU store), D-1709-A addendum (onPlaceholderResend
// extension), D-1715-A (isSufficientStoredMessage gate at the
// stored-message lookup) and D-1710-A (resumable encrypted download:
// Range resume + truncation detection + bounded retries inside
// MediaService.downloadMedia). Fully offline: fake download ports,
// fake fetches, and proto bytes built by the tree's own builder.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { MediaService } from '../dist/esm/services/media.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import {
	RecentMessageStore,
	ViewOnceDownloader,
	extractViewOnceFromRawMessage,
	hasUsableMediaCredentials,
	isSufficientStoredMessage
} from '../dist/esm/services/view-once-download.js'

const CHAT = '628111@s.whatsapp.net'
const isCode = (code) => (error) => error instanceof KernelError && error.code === code

const viewOnceImage = (overrides = {}, envelope = {}) => ({
	id: 'VO1',
	chatId: CHAT,
	from: '628222@s.whatsapp.net',
	fromMe: false,
	timestamp: 1_700_000_000_000,
	viewOnce: 'v2',
	...envelope,
	content: {
		image: {
			url: 'https://mmg.whatsapp.net/vo1',
			mimetype: 'image/jpeg',
			fileSha256: new Uint8Array(32),
			mediaKey: new Uint8Array(32).fill(7),
			caption: 'sekali lihat',
			...overrides
		}
	}
})

// ---- D-1709-A: RecentMessageStore bounds (LRU capacity + TTL) ----------------

test('D-1709-A: RecentMessageStore evicts the least recently used entry at capacity', () => {
	const store = new RecentMessageStore({ capacity: 2, ttlMs: 60_000, now: () => 1_000 })
	const msg = (id) => viewOnceImage({}, { id })
	store.remember(msg('A'))
	store.remember(msg('B'))
	assert.equal(store.get(CHAT, 'A')?.id, 'A', 'touching A makes B the LRU entry')
	store.remember(msg('C'))
	assert.equal(store.size, 2)
	assert.equal(store.get(CHAT, 'B'), undefined, 'B was evicted as least recently used')
	assert.equal(store.get(CHAT, 'A')?.id, 'A')
	assert.equal(store.get(CHAT, 'C')?.id, 'C')
	store.dispose()
	assert.equal(store.size, 0, 'dispose empties the store (invariant A)')
})

test('D-1709-A: RecentMessageStore expires entries past their TTL', () => {
	let now = 1_000
	const store = new RecentMessageStore({ capacity: 10, ttlMs: 500, now: () => now })
	store.remember(viewOnceImage())
	assert.ok(store.get(CHAT, 'VO1'))
	now = 1_501
	assert.equal(store.get(CHAT, 'VO1'), undefined, 'an entry older than the TTL is gone')
})

test('D-1709-A: RecentMessageStore rejects invalid options and messages with structured errors', () => {
	assert.throws(() => new RecentMessageStore({ capacity: 0 }), isCode('runtime/recent-store-invalid-options'))
	assert.throws(() => new RecentMessageStore({ ttlMs: -1 }), isCode('runtime/recent-store-invalid-options'))
	const store = new RecentMessageStore()
	assert.throws(() => store.remember({ id: '', chatId: CHAT, content: {} }), isCode('runtime/recent-store-invalid-message'))
	assert.throws(() => store.remember(null), isCode('runtime/recent-store-invalid-message'))
})

// ---- D-1709-A: credential recovery from the recent store ---------------------

test('D-1709-A: downloadViewOnce recovers a lost media key from the recent store', async () => {
	const requests = []
	const downloader = new ViewOnceDownloader(async (request) => {
		requests.push(request)
		return new Uint8Array([4, 2])
	})
	downloader.recentMessages.remember(viewOnceImage())
	const lost = viewOnceImage({ mediaKey: undefined })
	const result = await downloader.downloadViewOnce(lost)
	assert.deepEqual([...result.data], [4, 2])
	assert.deepEqual(requests[0].mediaKey, new Uint8Array(32).fill(7), 'the remembered key, not the lost one, drives the download')
})

test('D-1709-A: without a remembered copy the lost key is still the recorded clear error (control)', async () => {
	const downloader = new ViewOnceDownloader(async () => new Uint8Array([0]))
	await assert.rejects(() => downloader.downloadViewOnce(viewOnceImage({ mediaKey: undefined })), isCode('runtime/view-once-key-missing'))
})

test('D-1709-A: a key-less copy seen later does not overwrite a remembered copy that still has credentials', async () => {
	const downloader = new ViewOnceDownloader(async () => new Uint8Array([1]))
	await downloader.downloadViewOnce(viewOnceImage())
	const result = await downloader.downloadViewOnce(viewOnceImage({ mediaKey: undefined }))
	assert.deepEqual([...result.data], [1], 'recovery still works after the key-less copy passed through the surface')
})

// ---- D-1709-A: raw-byte extraction -------------------------------------------

const rawViewOnceBytes = () =>
	buildMessageProto(
		{
			image: {
				url: 'https://mmg.whatsapp.net/raw1',
				mimetype: 'image/jpeg',
				fileSha256: new Uint8Array(32).fill(3),
				mediaKey: new Uint8Array(32).fill(9),
				caption: 'dari byte mentah'
			}
		},
		{ viewOnce: 'v2' }
	)

const RAW_BASE = { id: 'RAW1', chatId: CHAT, from: '628222@s.whatsapp.net', fromMe: false, timestamp: 1_700_000_000_000 }

test('D-1709-A: extractViewOnceFromRawMessage recovers view-once credentials from raw proto bytes', () => {
	const recovered = extractViewOnceFromRawMessage(rawViewOnceBytes(), RAW_BASE)
	assert.ok(recovered, 'raw view-once bytes must recover a stored message')
	assert.equal(recovered.viewOnce, 'v2')
	assert.deepEqual(recovered.content.image.mediaKey, new Uint8Array(32).fill(9))
	assert.equal(recovered.content.image.url, 'https://mmg.whatsapp.net/raw1')
	assert.equal(hasUsableMediaCredentials(recovered), true)
})

test('D-1709-A: extractViewOnceFromRawMessage recovers nothing from non-view-once or garbage bytes', () => {
	const plain = buildMessageProto({ text: 'halo' })
	assert.equal(extractViewOnceFromRawMessage(plain, RAW_BASE), undefined)
	assert.equal(extractViewOnceFromRawMessage(new Uint8Array([0xff, 0x01, 0x02]), RAW_BASE), undefined)
	assert.equal(extractViewOnceFromRawMessage('not bytes', RAW_BASE), undefined)
})

test('D-1709-A: downloadViewOnceFromRaw downloads media recovered from raw bytes and remembers it', async () => {
	const requests = []
	const downloader = new ViewOnceDownloader(async (request) => {
		requests.push(request)
		return new Uint8Array([8])
	})
	const result = await downloader.downloadViewOnceFromRaw(rawViewOnceBytes(), RAW_BASE)
	assert.equal(result.type, 'image')
	assert.deepEqual([...result.data], [8])
	assert.equal(result.caption, 'dari byte mentah')
	assert.deepEqual(requests[0].mediaKey, new Uint8Array(32).fill(9))
	assert.ok(downloader.recentMessages.get(CHAT, 'RAW1'), 'the recovered message is remembered for later recovery')
	await assert.rejects(() => downloader.downloadViewOnceFromRaw(buildMessageProto({ text: 'x' }), RAW_BASE), isCode('runtime/view-once-no-media'))
})

// ---- D-1709-A addendum: onPlaceholderResend ----------------------------------

test('D-1709-A add.: onPlaceholderResend remembers recovered messages into the recent store', async () => {
	const downloader = new ViewOnceDownloader(async () => new Uint8Array([5]))
	const recovered = viewOnceImage({}, { id: 'PH1' })
	assert.equal(downloader.onPlaceholderResend(recovered), 1)
	assert.ok(downloader.recentMessages.get(CHAT, 'PH1'))
	// A later copy of the same message with its key gone now recovers.
	const result = await downloader.downloadViewOnce(viewOnceImage({ mediaKey: undefined }, { id: 'PH1' }))
	assert.deepEqual([...result.data], [5])
})

test('D-1709-A add.: onPlaceholderResend unwraps a deviceSentMessage envelope before remembering', () => {
	const downloader = new ViewOnceDownloader(async () => new Uint8Array([0]))
	const wrapped = viewOnceImage({}, { id: 'PH2' })
	wrapped.content = { deviceSentMessage: { message: wrapped.content } }
	assert.equal(downloader.onPlaceholderResend([wrapped]), 1)
	const remembered = downloader.recentMessages.get(CHAT, 'PH2')
	assert.ok(remembered)
	assert.equal(remembered.content.image.url, 'https://mmg.whatsapp.net/vo1', 'the remembered copy carries the unwrapped media content')
	assert.equal(hasUsableMediaCredentials(remembered), true)
})

// ---- D-1715-A: the sufficiency gate ------------------------------------------

test('D-1715-A: isSufficientStoredMessage rejects placeholder stubs and view-once media without usable credentials', () => {
	assert.equal(isSufficientStoredMessage({ ...viewOnceImage(), content: {} }), false, 'an empty-content placeholder stub is not sufficient')
	assert.equal(isSufficientStoredMessage(viewOnceImage({ mediaKey: undefined })), false, 'view-once media without a key is not sufficient')
	assert.equal(isSufficientStoredMessage(viewOnceImage({ url: undefined })), false, 'view-once media without a locator is not sufficient')
	assert.equal(isSufficientStoredMessage(null), false)
	assert.equal(isSufficientStoredMessage(viewOnceImage()), true, 'a whole view-once message is sufficient (control)')
	assert.equal(isSufficientStoredMessage({ ...viewOnceImage(), content: { text: 'halo' } }), true, 'real non-media content is sufficient (control)')
})

test('D-1715-A: downloadViewOnce re-fetches an insufficient stored message through getMessage before downloading', async () => {
	const calls = []
	const downloader = new ViewOnceDownloader(async () => new Uint8Array([7]), {
		getMessage: async (key) => {
			calls.push(key)
			return viewOnceImage()
		}
	})
	const result = await downloader.downloadViewOnce(viewOnceImage({ mediaKey: undefined }))
	assert.deepEqual([...result.data], [7])
	assert.deepEqual(calls, [{ chatId: CHAT, id: 'VO1' }], 'the insufficient copy was re-fetched exactly once')
})

test('D-1715-A: downloadViewOnce does not re-fetch a sufficient stored message (control)', async () => {
	let calls = 0
	const downloader = new ViewOnceDownloader(async () => new Uint8Array([7]), {
		getMessage: async () => {
			calls += 1
			return undefined
		}
	})
	await downloader.downloadViewOnce(viewOnceImage())
	assert.equal(calls, 0)
})

test('D-1715-A: when re-fetch yields nothing usable, the fallback is direct || fromRecent', async () => {
	const downloader = new ViewOnceDownloader(async () => new Uint8Array([3]), {
		getMessage: async () => undefined
	})
	downloader.recentMessages.remember(viewOnceImage())
	const result = await downloader.downloadViewOnce(viewOnceImage({ mediaKey: undefined }))
	assert.deepEqual([...result.data], [3], 'the remembered copy supplied the credentials after the re-fetch came back empty')
})

// ---- D-1710-A: resumable download ---------------------------------------------

const node = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) {
		built.content = content
	}

	return built
}

class FakePort {
	constructor() {
		this.me = { id: '628111@s.whatsapp.net', name: 'Tester' }
	}

	sendNode() {}

	async query() {
		throw new Error('no media_conn needed for url downloads')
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

	get signal() {
		return undefined
	}

	get identity() {
		return undefined
	}
}

const sha256 = (bytes) => new Uint8Array(createHash('sha256').update(bytes).digest())
const plaintextRequest = (bytes, extra = {}) => {
	const digest = sha256(bytes)
	return { mediaType: 'image', fileSha256: digest, fileEncSha256: digest, ...extra }
}

const streamOf = (bytes, failAt = -1) => {
	let pulls = 0
	return new ReadableStream({
		pull(controller) {
			pulls += 1
			if (failAt >= 0 && bytes.length > failAt) {
				if (pulls === 1) {
					controller.enqueue(bytes.subarray(0, failAt))
					return
				}

				controller.error(new Error('connection reset mid-body'))
				return
			}

			controller.enqueue(bytes)
			controller.close()
		}
	})
}

const headersOf = (map) => ({ get: (name) => map[name.toLowerCase()] ?? null })

test('D-1710-A: a body truncated by a mid-stream failure resumes with a Range request from the last received byte', async () => {
	const bytes = new TextEncoder().encode('resumable media payload that must arrive whole, byte for byte')
	const seen = []
	const fetch = async (url, init) => {
		seen.push(init)
		if (seen.length === 1) {
			return {
				ok: true,
				status: 200,
				json: async () => ({}),
				arrayBuffer: async () => bytes.buffer,
				body: streamOf(bytes, 10),
				headers: headersOf({ 'content-length': String(bytes.length) })
			}
		}

		const start = Number(/^bytes=(\d+)-$/.exec(init.headers.Range)[1])
		const rest = bytes.subarray(start)
		return {
			ok: true,
			status: 206,
			json: async () => ({}),
			arrayBuffer: async () => rest.buffer,
			body: streamOf(rest),
			headers: headersOf({ 'content-range': `bytes ${start}-${bytes.length - 1}/${bytes.length}`, 'content-length': String(rest.length) })
		}
	}
	const media = new MediaService(new FakePort(), undefined, { fetch })
	const out = await media.downloadMedia(plaintextRequest(bytes, { url: 'https://mmg.whatsapp.net/mms/image/resume' }))
	assert.deepEqual(out, bytes)
	assert.equal(seen.length, 2)
	assert.equal(seen[0].headers, undefined, 'the first fetch carries no Range header')
	assert.equal(seen[1].headers.Range, 'bytes=10-', 'the resume continues exactly where the stream failed')
})

test('D-1710-A: a body that ends short of its advertised content-length is resumed, not accepted', async () => {
	const bytes = new TextEncoder().encode('short body that lies about being complete in its headers')
	const seen = []
	const fetch = async (url, init) => {
		seen.push(init)
		if (seen.length === 1) {
			const head = bytes.subarray(0, 12)
			return {
				ok: true,
				status: 200,
				json: async () => ({}),
				arrayBuffer: async () => head.buffer,
				body: streamOf(head),
				headers: headersOf({ 'content-length': String(bytes.length) })
			}
		}

		const start = Number(/^bytes=(\d+)-$/.exec(init.headers.Range)[1])
		const rest = bytes.subarray(start)
		return {
			ok: true,
			status: 206,
			json: async () => ({}),
			arrayBuffer: async () => rest.buffer,
			body: streamOf(rest),
			headers: headersOf({ 'content-range': `bytes ${start}-${bytes.length - 1}/${bytes.length}` })
		}
	}
	const media = new MediaService(new FakePort(), undefined, { fetch })
	const out = await media.downloadMedia(plaintextRequest(bytes, { url: 'https://mmg.whatsapp.net/mms/image/short' }))
	assert.deepEqual(out, bytes)
	assert.equal(seen[1].headers.Range, 'bytes=12-')
})

test('D-1710-A: a host that ignores Range and answers 200 restarts the body from that reply', async () => {
	const bytes = new TextEncoder().encode('range-ignoring host still delivers the whole body eventually')
	let calls = 0
	const fetch = async () => {
		calls += 1
		if (calls === 1) {
			return {
				ok: true,
				status: 200,
				json: async () => ({}),
				arrayBuffer: async () => bytes.buffer,
				body: streamOf(bytes, 6),
				headers: headersOf({ 'content-length': String(bytes.length) })
			}
		}

		return {
			ok: true,
			status: 200,
			json: async () => ({}),
			arrayBuffer: async () => bytes.buffer,
			body: streamOf(bytes),
			headers: headersOf({ 'content-length': String(bytes.length) })
		}
	}
	const media = new MediaService(new FakePort(), undefined, { fetch })
	const out = await media.downloadMedia(plaintextRequest(bytes, { url: 'https://mmg.whatsapp.net/mms/image/ignore-range' }))
	assert.deepEqual(out, bytes)
	assert.equal(calls, 2)
})

test('D-1710-A: resume retries are bounded at 8 fetches, then the download fails structured', async () => {
	const bytes = new TextEncoder().encode('a body whose host keeps cutting it at the same place forever')
	let calls = 0
	const fetch = async (url, init) => {
		calls += 1
		const start = init.headers?.Range ? Number(/^bytes=(\d+)-$/.exec(init.headers.Range)[1]) : 0
		const slice = bytes.subarray(start, start + 4)
		return {
			ok: start === 0,
			status: start === 0 ? 200 : 206,
			json: async () => ({}),
			arrayBuffer: async () => slice.buffer,
			body: streamOf(slice),
			headers: headersOf(
				start === 0
					? { 'content-length': String(bytes.length) }
					: { 'content-range': `bytes ${start}-${start + slice.length - 1}/${bytes.length}` }
			)
		}
	}
	const media = new MediaService(new FakePort(), undefined, { fetch })
	await assert.rejects(
		() => media.downloadMedia(plaintextRequest(bytes, { url: 'https://mmg.whatsapp.net/mms/image/always-cut' })),
		isCode('service/download-failed')
	)
	assert.equal(calls, 8, 'exactly the recorded retry bound of 8 fetches was spent')
})

test('D-1710-A: the byte cap still applies across a resumed download, not per segment', async () => {
	const bytes = new TextEncoder().encode('0123456789abcdef0123456789abcdef')
	let calls = 0
	const fetch = async (url, init) => {
		calls += 1
		const start = init.headers?.Range ? Number(/^bytes=(\d+)-$/.exec(init.headers.Range)[1]) : 0
		const slice = bytes.subarray(start, start + 10)
		return {
			ok: start === 0,
			status: start === 0 ? 200 : 206,
			json: async () => ({}),
			arrayBuffer: async () => slice.buffer,
			body: streamOf(slice),
			headers: headersOf(
				start === 0
					? { 'content-length': String(bytes.length) }
					: { 'content-range': `bytes ${start}-${start + slice.length - 1}/${bytes.length}` }
			)
		}
	}
	const media = new MediaService(new FakePort(), undefined, { fetch, maxDownloadBytes: 16 })
	await assert.rejects(
		() => media.downloadMedia(plaintextRequest(bytes, { url: 'https://mmg.whatsapp.net/mms/image/too-big' })),
		isCode('service/media-too-large')
	)
	assert.ok(calls >= 2, 'the cap tripped on a resumed segment, proving segments share one budget')
})

test('D-1710-A: an HTTP failure stays a single-attempt download-failed, not a resume loop (control)', async () => {
	let calls = 0
	const fetch = async () => {
		calls += 1
		return { ok: false, status: 404, json: async () => ({}), arrayBuffer: async () => new ArrayBuffer(0), headers: headersOf({}) }
	}
	const media = new MediaService(new FakePort(), undefined, { fetch })
	await assert.rejects(
		() => media.downloadMedia(plaintextRequest(new TextEncoder().encode('x'), { url: 'https://mmg.whatsapp.net/mms/image/gone' })),
		isCode('service/download-failed')
	)
	assert.equal(calls, 1)
})
