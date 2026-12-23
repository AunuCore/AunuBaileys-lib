// fix1672 (HB-878 addendum 32): fix1508 widened the
// server-issued directPath domain (base64 query alphabet,
// full-URL form) at the download gate only — the inspector,
// view-once and newsletter mirrors kept judging the older
// WithQuery/plain domains, so a genuine server-issued locator
// read as unusable. The mirrors now judge and carry the
// normalised server-issued form, and url agreement compares
// the normalised pathname.

import assert from 'node:assert/strict'
import test from 'node:test'

import { inspectMediaDownload } from '../dist/esm/services/media-inspect.js'
import { parseNewsletterMetadata } from '../dist/esm/services/newsletter.js'
import { ViewOnceDownloader, hasUsableMediaCredentials, isSufficientStoredMessage } from '../dist/esm/services/view-once-download.js'

const BARE = '/v/t62.7118-24/12345678_n.enc'
const PLAIN_Q = '/v/t62.7118-24/12345678_n.enc?ccb=11-4&oh=xyz123&oe=65F0A1B2'
const B64_Q = '/v/t62.7118-24/12345678_n.enc?ccb=11-4&oh=Ab3+/xY9==&oe=65F0A1B2'
const FULL_URL = `https://mmg.whatsapp.net${B64_Q}`
const key32 = new Uint8Array(32).fill(7)
const sha32 = new Uint8Array(32).fill(3)
const enc32 = new Uint8Array(32).fill(4)

const record = (directPath, url) => ({
	content: {
		image: {
			directPath,
			...(url !== undefined ? { url } : {}),
			mimetype: 'image/jpeg',
			mediaKey: key32,
			fileSha256: sha32,
			fileEncSha256: enc32,
			fileLength: 100
		}
	}
})

test('fix1672: the inspector accepts a base64-query server-issued directPath', () => {
	const verdict = inspectMediaDownload(record(B64_Q))
	assert.equal(verdict.status, 'ready')
	assert.equal(verdict.media?.directPath, B64_Q)
})

test('fix1672: the inspector accepts the full-URL form and carries the normalised locator', () => {
	const verdict = inspectMediaDownload(record(FULL_URL))
	assert.equal(verdict.status, 'ready')
	assert.equal(verdict.media?.directPath, B64_Q)
})

test('fix1672: an agreeing url beside a query directPath is kept', () => {
	const verdict = inspectMediaDownload(record(PLAIN_Q, `https://mmg.whatsapp.net${PLAIN_Q}`))
	assert.equal(verdict.status, 'ready')
	assert.equal(verdict.media?.url, `https://mmg.whatsapp.net${PLAIN_Q}`)
	assert.equal(verdict.media?.directPath, PLAIN_Q)

	const bare = inspectMediaDownload(record(BARE, `https://mmg.whatsapp.net${BARE}`))
	assert.equal(bare.media?.url, `https://mmg.whatsapp.net${BARE}`)
})

test('fix1672: view-once downloads through a base64-query directPath', async () => {
	const message = {
		chatId: '6281212@s.whatsapp.net',
		id: 'm1',
		viewOnce: 'v2',
		content: { image: { mediaKey: key32, directPath: B64_Q, fileSha256: sha32, fileEncSha256: enc32 } }
	}
	let seenDirectPath
	const downloader = new ViewOnceDownloader(async (request) => {
		seenDirectPath = request.directPath
		return new Uint8Array([1, 2, 3])
	})
	const result = await downloader.downloadViewOnce(message)
	assert.equal(result.type, 'image')
	assert.equal(seenDirectPath, B64_Q)
	assert.equal(hasUsableMediaCredentials(message), true)
	assert.equal(isSufficientStoredMessage(message), true)
})

test('fix1672: a newsletter picture directPath in server-issued form surfaces normalised', () => {
	const meta = parseNewsletterMetadata({
		id: '120363123456789@newsletter',
		picture: { direct_path: FULL_URL, id: 'pic1' }
	})
	assert.equal(meta.pictureDirectPath, B64_Q)
})
