// fix321-history-fetch-credential-shape.test.mjs — batch 3.0.21
// item 17 (HB-1004 addendum 178): fetchChunkBytes forwarded
// the notification's mediaKey/fileSha256/fileEncSha256 to
// the downloader port without any domain validation — a
// string key, a 5-byte hash and a numeric hash rode into a
// DownloadRequest typed as bytes, and the emptiness checks
// read .length plainly. The pipeline boundary now enforces
// the 32-byte domain itself. Trials fail without the fix.

import assert from 'node:assert/strict'
import { deflateSync } from 'node:zlib'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { KernelError } from '../dist/esm/kernel/errors.js'
import { HistorySyncService } from '../dist/esm/services/history-pipeline.js'

const hasCode = (code) => (err) => err instanceof KernelError && err.code === code
const KEY32 = new Uint8Array(32).fill(7)
const HASH32 = new Uint8Array(32).fill(9)
const EMPTY_DOC = new Uint8Array(deflateSync(new Uint8Array(0)))

const mkService = (capture) => {
	const bus = new TypedBus()
	const svc = new HistorySyncService({
		bus,
		downloader: {
			downloadMedia: async (request) => {
				capture.push(request)
				return new Uint8Array(EMPTY_DOC)
			}
		}
	})
	svc.start()
	return svc
}

const route = (notification) => ({ notification: { syncType: 0, directPath: '/v/hist1', ...notification }, fromMe: true })

test('item 17: malformed credential fields refuse at the pipeline boundary, before any download', async () => {
	for (const [label, notification] of [
		['string mediaKey', { mediaKey: 'bukan-bytes', fileSha256: HASH32, fileEncSha256: HASH32 }],
		['5-byte fileSha256', { mediaKey: KEY32, fileSha256: new Uint8Array(5), fileEncSha256: HASH32 }],
		['numeric fileEncSha256', { mediaKey: KEY32, fileSha256: HASH32, fileEncSha256: 42 }],
		['31-byte mediaKey', { mediaKey: new Uint8Array(31), fileSha256: HASH32, fileEncSha256: HASH32 }],
		['null fileSha256', { mediaKey: KEY32, fileSha256: null, fileEncSha256: HASH32 }],
		['Proxy-wrapped mediaKey', { mediaKey: new Proxy(new Uint8Array(KEY32), {}), fileSha256: HASH32, fileEncSha256: HASH32 }]
	]) {
		const capture = []
		const svc = mkService(capture)
		await assert.rejects(() => svc.handleNotification(route(notification)), hasCode('service/invalid-history-sync'), label)
		assert.equal(capture.length, 0, `${label}: the downloader is never handed the malformed request`)
		svc.dispose()
	}
})

test('item 17 control: well-formed credentials reach the downloader as intrinsic copies', async () => {
	const capture = []
	const svc = mkService(capture)
	const mediaKey = new Uint8Array(KEY32)
	const ok = await svc.handleNotification(route({ mediaKey, fileSha256: new Uint8Array(HASH32), fileEncSha256: new Uint8Array(HASH32) }))
	assert.equal(ok, true)
	assert.equal(capture.length, 1)
	const request = capture[0]
	assert.equal(request.mediaType, 'md-msg-hist')
	assert.equal(request.directPath, '/v/hist1')
	assert.deepEqual(request.mediaKey, KEY32)
	assert.deepEqual(request.fileSha256, HASH32)
	assert.deepEqual(request.fileEncSha256, HASH32)

	// The request carries copies, not the notification's live arrays.
	assert.notEqual(request.mediaKey, mediaKey)
	mediaKey[0] = 0xff
	assert.equal(request.mediaKey[0], KEY32[0])
	svc.dispose()
})

test('item 17: a Proxy-wrapped inline payload meets the structured verdict', async () => {
	const capture = []
	const svc = mkService(capture)
	await assert.rejects(
		() => svc.handleNotification(route({ initialHistBootstrapInlinePayload: new Proxy(new Uint8Array(EMPTY_DOC), {}) })),
		hasCode('service/invalid-history-sync')
	)
	assert.equal(capture.length, 0)
	svc.dispose()

	// Control: the plain inline payload processes.
	const svc2 = mkService(capture)
	assert.equal(await svc2.handleNotification(route({ initialHistBootstrapInlinePayload: new Uint8Array(EMPTY_DOC) })), true)
	svc2.dispose()
})
