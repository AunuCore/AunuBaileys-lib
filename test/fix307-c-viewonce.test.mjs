// fix307-c-viewonce.test.mjs — Batch C regression tests: the
// view-once downloader's credential predicate, recovery consult
// and port-failure wrapping (src/services/view-once-download.ts).
//
// HB-823: a raw rejection from either injected port (the download
//   port, the getMessage re-fetch port) propagated unwrapped —
//   no error code at all.
// HB-853: hasUsableMediaCredentials accepted any non-empty media
//   key (length > 0), so a corrupt 16-byte key counted as usable:
//   it evicted the intact 32-byte copy from the recent store,
//   passed the sufficiency gate (no re-fetch), and suppressed
//   the credential recovery — the media stayed permanently
//   undownloadable.
// HB-854: downloadMedia consulted the recent store only when the
//   key was missing/empty; a copy whose key survived but whose
//   url/directPath were gone failed view-once-no-locator without
//   ever trying the intact remembered copy.
//
// Fully offline; the download port is a local fake that, like the
// real media service, requires a 32-byte key.

import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import {
	ViewOnceDownloader,
	hasUsableMediaCredentials,
	isSufficientStoredMessage
} from '../dist/esm/services/view-once-download.js'

const hasCode = (code) => (err) => err instanceof KernelError && err.code === code

const key32 = (fill) => new Uint8Array(32).fill(fill)
const key16 = new Uint8Array(16).fill(9)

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
const bad16Msg = mkMsg({ mediaKey: key16, url: 'https://mmg.whatsapp.net/x', directPath: '/x' })
const emptyKeyMsg = mkMsg({ mediaKey: new Uint8Array(0), url: 'https://mmg.whatsapp.net/x', directPath: '/x' })
const noLocatorMsg = mkMsg({ mediaKey: key32(9) })
const emptyKeyNoLocatorMsg = mkMsg({ mediaKey: new Uint8Array(0) })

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

// ---- HB-853: the usability predicate ------------------------------------------------

test('HB-853: a 16-byte media key is not usable credentials', () => {
	assert.equal(hasUsableMediaCredentials(bad16Msg), false)
	assert.equal(isSufficientStoredMessage(bad16Msg), false)
	// Controls: the intact key is usable and sufficient; an empty
	// key was and stays unusable.
	assert.equal(hasUsableMediaCredentials(goodMsg), true)
	assert.equal(isSufficientStoredMessage(goodMsg), true)
	assert.equal(hasUsableMediaCredentials(emptyKeyMsg), false)
})

test('HB-853: a corrupt-key copy neither evicts the intact copy nor blocks its recovery', async () => {
	const { calls, port } = spyPort()
	const downloader = new ViewOnceDownloader(port)
	downloader.recentMessages.remember(goodMsg)
	const result = await downloader.downloadViewOnce(bad16Msg)
	assert.equal(result.data.length, 3)
	assert.equal(calls.length, 1)
	assert.equal(calls[0].mediaKey.length, 32, 'the download rode the intact remembered key')
	const stored = downloader.recentMessages.get('628111@s.whatsapp.net', 'm1')
	assert.equal(stored.content.image.mediaKey.length, 32, 'the intact copy survived in the recent store')
})

test('HB-853: the sufficiency gate re-fetches a corrupt-key copy when a re-fetch port is wired', async () => {
	const { calls, port } = spyPort()
	const downloader = new ViewOnceDownloader(port, { getMessage: async () => goodMsg })
	const result = await downloader.downloadViewOnce(bad16Msg)
	assert.equal(result.data.length, 3)
	assert.equal(calls[0].mediaKey.length, 32)
})

test('HB-853 facet: with no intact copy anywhere, a corrupt key still fails noisily', async () => {
	const downloader = new ViewOnceDownloader(mediaLikePort)
	// HB-853 addendum 2 (3.0.8): the failure used to surface as
	// the port's service/invalid-request; the downloadMedia gate
	// now refuses a non-32-byte key itself with the module's
	// recorded runtime/view-once-key-missing, before the port is
	// ever called. The full addendum-2 matrix lives in
	// test/fix308-d-viewonce.test.mjs.
	await assert.rejects(() => downloader.downloadViewOnce(bad16Msg), hasCode('runtime/view-once-key-missing'))
})

// ---- HB-854: recovery also fires when only the locator is gone -----------------------

test('HB-854: a key-intact copy with no locator recovers from the remembered copy', async () => {
	const { calls, port } = spyPort()
	const downloader = new ViewOnceDownloader(port)
	downloader.recentMessages.remember(goodMsg)
	const result = await downloader.downloadViewOnce(noLocatorMsg)
	assert.equal(result.data.length, 3)
	assert.equal(calls.length, 1)
	assert.equal(calls[0].url, 'https://mmg.whatsapp.net/x', 'the download rode the remembered locator')
})

test('HB-854 control: an empty-key copy with no locator recovers as before', async () => {
	const { calls, port } = spyPort()
	const downloader = new ViewOnceDownloader(port)
	downloader.recentMessages.remember(goodMsg)
	const result = await downloader.downloadViewOnce(emptyKeyNoLocatorMsg)
	assert.equal(result.data.length, 3)
	assert.equal(calls[0].mediaKey.length, 32)
})

test('HB-854 control: with no remembered copy, a locator-less copy still fails view-once-no-locator', async () => {
	const downloader = new ViewOnceDownloader(mediaLikePort)
	await assert.rejects(() => downloader.downloadViewOnce(noLocatorMsg), hasCode('runtime/view-once-no-locator'))
})

// ---- HB-823: port rejections are wrapped ------------------------------------------------

test('HB-823: a raw download-port rejection is wrapped with a code and the reason kept', async () => {
	const downloader = new ViewOnceDownloader(async () => {
		throw new Error('boom-download')
	})
	await assert.rejects(
		() => downloader.downloadViewOnce(goodMsg),
		(err) => err instanceof KernelError && err.code === 'runtime/view-once-download-failed' && err.context?.reason === 'boom-download'
	)
})

test('HB-823: a raw re-fetch-port rejection is wrapped with a code and the reason kept', async () => {
	const stub = { id: 'm9', chatId: '628111@s.whatsapp.net', from: '628111@s.whatsapp.net', fromMe: false, timestamp: 1700000000, content: {} }
	const downloader = new ViewOnceDownloader(mediaLikePort, {
		getMessage: async () => {
			throw new Error('boom-refetch')
		}
	})
	await assert.rejects(
		() => downloader.downloadViewOnce(stub),
		(err) => err instanceof KernelError && err.code === 'runtime/view-once-refetch-failed' && err.context?.reason === 'boom-refetch'
	)
})

test('HB-823: a structured port failure keeps its own code (no double wrap)', async () => {
	const downloader = new ViewOnceDownloader(async () => {
		throw new KernelError('service/download-failed', 'the media service said no', {})
	})
	await assert.rejects(() => downloader.downloadViewOnce(goodMsg), hasCode('service/download-failed'))
})
