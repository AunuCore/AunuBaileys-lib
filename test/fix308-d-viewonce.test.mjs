// fix308-d-viewonce.test.mjs — Batch D (3.0.8) regression tests
// for the view-once downloader (src/services/view-once-download.ts).
//
// HB-853 add. 1: the usability predicate counted an EMPTY-string
//   url/directPath as a usable locator (it only type-checked), so
//   a copy carrying '' evicted the intact copy from the recent
//   store, passed the sufficiency gate without a re-fetch, and
//   suppressed the credential recovery — the exact damage HB-853
//   fixed for the key half, on the locator half. A usable
//   locator must be a non-empty string, and the download gate
//   treats '' as no locator at all.
// HB-853 add. 2: the downloadMedia key gate refused only a
//   zero-length key, so a corrupt 16/33-byte key that survived
//   recovery was handed to the media port and rejected across
//   the layer boundary as service/invalid-request instead of
//   the module's recorded runtime/view-once-key-missing. The
//   gate now demands exactly 32 bytes, like the predicate.
//
// Fully offline; the download port is a local fake that, like
// the real media service, requires a 32-byte key.

import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { ViewOnceDownloader, hasUsableMediaCredentials, isSufficientStoredMessage } from '../dist/esm/services/view-once-download.js'

const hasCode = (code) => (err) => err instanceof KernelError && err.code === code

const key32 = (fill) => new Uint8Array(32).fill(fill)

const mkMsg = (media, id = 'm1') => ({
	id,
	chatId: '628111@s.whatsapp.net',
	from: '628111@s.whatsapp.net',
	fromMe: false,
	timestamp: 1700000000,
	viewOnce: 'v2',
	content: { image: media }
})
const goodMsg = mkMsg({ mediaKey: key32(7), url: 'https://mmg.whatsapp.net/x', directPath: '/x' })
const emptyUrlMsg = mkMsg({ mediaKey: key32(8), url: '' })
const emptyPathMsg = mkMsg({ mediaKey: key32(8), directPath: '' })

/** A download port with the media service's contract: only a 32-byte key decrypts. */
const mediaLikePort = async (request) => {
	if (!(request.mediaKey instanceof Uint8Array) || request.mediaKey.length !== 32) {
		throw new KernelError('service/invalid-request', 'downloadMedia requires a 32-byte media key', {})
	}

	return new Uint8Array([9, 9, 9])
}

const spyPort = () => {
	const calls = []
	const port = async (request) => {
		calls.push(request)
		return mediaLikePort(request)
	}
	return { calls, port }
}

// ---- HB-853 add. 1: an empty-string locator is not usable -------------------------

test('HB-853 add. 1: an empty-string url or directPath is not usable credentials', () => {
	assert.equal(hasUsableMediaCredentials(emptyUrlMsg), false)
	assert.equal(hasUsableMediaCredentials(emptyPathMsg), false)
	assert.equal(isSufficientStoredMessage(emptyUrlMsg), false)
	// Controls: a real locator is usable, an empty url beside a
	// real directPath still counts, and a missing locator was
	// and stays unusable.
	assert.equal(hasUsableMediaCredentials(goodMsg), true)
	assert.equal(hasUsableMediaCredentials(mkMsg({ mediaKey: key32(7), url: '', directPath: '/x' })), true)
	assert.equal(hasUsableMediaCredentials(mkMsg({ mediaKey: key32(7) })), false)
})

test('HB-853 add. 1: an empty-locator copy neither evicts the intact copy nor blocks its recovery', async () => {
	const { calls, port } = spyPort()
	const downloader = new ViewOnceDownloader(port)
	downloader.recentMessages.remember(goodMsg)
	const result = await downloader.downloadViewOnce(emptyUrlMsg)
	assert.equal(result.data.length, 3)
	assert.equal(calls.length, 1)
	assert.equal(calls[0].url, 'https://mmg.whatsapp.net/x', 'the download rode the intact remembered locator')
	const stored = downloader.recentMessages.get('628111@s.whatsapp.net', 'm1')
	assert.equal(stored.content.image.url, 'https://mmg.whatsapp.net/x', 'the intact copy survived in the recent store')
})

test('HB-853 add. 1: an empty-locator copy with no intact copy fails as no-locator, before the port', async () => {
	const { calls, port } = spyPort()
	const downloader = new ViewOnceDownloader(port)
	await assert.rejects(() => downloader.downloadViewOnce(emptyUrlMsg), hasCode('runtime/view-once-no-locator'))
	await assert.rejects(() => downloader.downloadViewOnce(emptyPathMsg), hasCode('runtime/view-once-no-locator'))
	assert.equal(calls.length, 0, 'an empty locator must never reach the download port')
})

// ---- HB-853 add. 2: the key gate demands exactly 32 bytes --------------------------

test('HB-853 add. 2: a 16-byte or 33-byte key fails as view-once-key-missing, before the port', async () => {
	const { calls, port } = spyPort()
	const downloader = new ViewOnceDownloader(port)
	const key16Msg = mkMsg({ mediaKey: new Uint8Array(16).fill(9), url: 'https://mmg.whatsapp.net/x', directPath: '/x' })
	const key33Msg = mkMsg({ mediaKey: new Uint8Array(33).fill(9), url: 'https://mmg.whatsapp.net/x', directPath: '/x' })
	await assert.rejects(() => downloader.downloadViewOnce(key16Msg), hasCode('runtime/view-once-key-missing'))
	await assert.rejects(() => downloader.downloadViewOnce(key33Msg), hasCode('runtime/view-once-key-missing'))
	assert.equal(calls.length, 0, 'a corrupt key must never reach the download port')
})

test('HB-853 add. 2 control: a zero-length key keeps the same code, and a 32-byte key still downloads', async () => {
	const { calls, port } = spyPort()
	const downloader = new ViewOnceDownloader(port)
	const emptyKeyMsg = mkMsg({ mediaKey: new Uint8Array(0), url: 'https://mmg.whatsapp.net/x', directPath: '/x' })
	await assert.rejects(() => downloader.downloadViewOnce(emptyKeyMsg), hasCode('runtime/view-once-key-missing'))
	const result = await downloader.downloadViewOnce(goodMsg)
	assert.equal(result.data.length, 3)
	assert.equal(calls.length, 1)
})
