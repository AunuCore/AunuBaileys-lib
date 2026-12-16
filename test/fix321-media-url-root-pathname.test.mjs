// fix321-media-url-root-pathname.test.mjs — batch 3.0.21
// item 88 (HB-1021 addendum 2): a download url whose pathname
// is the root (/) named no blob yet passed the predicate,
// earned a ready verdict from the inspector, and was fetched
// whole as media — while the directPath branch has demanded
// a real segment since HB-1021. Trials fail without the fix.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { inspectMediaDownload } from '../dist/esm/services/media-inspect.js'
import { isValidMediaDownloadUrl, MediaService } from '../dist/esm/services/media.js'

const hasCode = (code) => (err) => err instanceof KernelError && err.code === code
const sha = (bytes) => new Uint8Array(createHash('sha256').update(bytes).digest())

const mediaConnResult = (hosts) => ({
	tag: 'iq',
	attrs: { type: 'result' },
	content: [{ tag: 'media_conn', attrs: { auth: 'AUTH1', ttl: '3600' }, content: hosts.map((hostname) => ({ tag: 'host', attrs: { hostname } })) }]
})

const respOf = (blob) => ({
	ok: true,
	status: 200,
	json: async () => ({}),
	arrayBuffer: async () => blob.buffer.slice(blob.byteOffset, blob.byteOffset + blob.byteLength),
	body: null,
	headers: { get: (n) => (n === 'content-length' ? String(blob.length) : null) }
})

test('item 88: the download-url predicate refuses a root pathname', () => {
	assert.equal(isValidMediaDownloadUrl('https://mmg.whatsapp.net/'), false)
	assert.equal(isValidMediaDownloadUrl('https://mmg.whatsapp.net'), false)
	assert.equal(isValidMediaDownloadUrl('https://mmg.whatsapp.net/?oh=token'), false)
	assert.equal(isValidMediaDownloadUrl('https://mmg.whatsapp.net/v/'), false, 'a trailing empty segment names no blob')
	assert.equal(isValidMediaDownloadUrl('https://mmg.whatsapp.net//v/x'), false, 'an empty segment names no blob')

	// Controls: real blob locators keep passing, query included.
	assert.equal(isValidMediaDownloadUrl('https://mmg.whatsapp.net/v/x'), true)
	assert.equal(isValidMediaDownloadUrl('https://mmg.whatsapp.net/v/t62/file.enc?oh=abc&oe=123'), true)
	assert.equal(isValidMediaDownloadUrl('https://evil.example.test/v/x'), false, 'the host allowlist still binds')
})

test('item 88: downloadMedia refuses a root url before any fetch', async () => {
	const blob = new Uint8Array([10, 20, 30, 40])
	const h = sha(blob)
	let fetchCalls = 0
	const port = { query: async () => mediaConnResult(['mmg.whatsapp.net']) }
	const svc = new MediaService(port, undefined, {
		fetch: async () => {
			fetchCalls += 1
			return respOf(blob)
		},
		timeoutMs: 5000
	})
	await assert.rejects(
		() => svc.downloadMedia({ url: 'https://mmg.whatsapp.net/', mediaType: 'image', fileSha256: h, fileEncSha256: h }),
		hasCode('service/invalid-request')
	)
	assert.equal(fetchCalls, 0)

	// Control: the same download under a real locator succeeds.
	assert.deepEqual(await svc.downloadMedia({ url: 'https://mmg.whatsapp.net/v/b1', mediaType: 'image', fileSha256: h, fileEncSha256: h }), blob)
	assert.equal(fetchCalls, 1)
})

test('item 88: the inspector gives no ready verdict to a root url', () => {
	const h = sha(new Uint8Array([10, 20, 30, 40]))
	const rootOnly = inspectMediaDownload({ imageMessage: { url: 'https://mmg.whatsapp.net/', mimetype: 'image/jpeg', fileSha256: h, fileEncSha256: h } })
	assert.equal(rootOnly.status, 'unavailable')

	const control = inspectMediaDownload({ imageMessage: { url: 'https://mmg.whatsapp.net/v/b1', mimetype: 'image/jpeg', fileSha256: h, fileEncSha256: h } })
	assert.equal(control.status, 'ready')
})

test('item 88 (parity): the caller-allowed url branch refuses a root pathname', async () => {
	const { buildMessageProto } = await import('../dist/esm/services/message-proto.js')
	// Batch 3.0.26 amendment (item 27, HB-878 add. 26): a
	// caller-allowed url carries its directPath (the url's
	// pathname) so the root-pathname verdicts below stay
	// the ones under test.
	const stickerContent = (url) => ({
		sticker: { url, directPath: new URL(url).pathname, mimetype: 'image/webp', fileSha256: new Uint8Array(32).fill(7), mediaKey: new Uint8Array(32).fill(9), fileLength: 10 }
	})
	const options = { allowedMediaHosts: ['media.example.test'] }

	assert.throws(() => buildMessageProto(stickerContent('https://media.example.test/'), options), hasCode('content/invalid-locator'))
	assert.throws(() => buildMessageProto(stickerContent('https://media.example.test/v/'), options), hasCode('content/invalid-locator'))

	// Control: a real locator on the caller-allowed host encodes.
	assert.ok(buildMessageProto(stickerContent('https://media.example.test/v/s1'), options).length > 0)
})
