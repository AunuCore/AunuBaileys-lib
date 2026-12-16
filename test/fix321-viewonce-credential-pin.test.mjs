// fix321-viewonce-credential-pin.test.mjs — batch 3.0.21 item 24
// (HB-1004 addendum 180): the credential verdict was re-read at
// every boundary — a mediaKey getter answering a good 32-byte
// key for selection and the recovery check, then a 16-byte key
// for the download snapshot, failed key-missing while the recent
// store's good copy was never consulted. The media fields are
// now snapshotted once at selection and that snapshot is what
// the download judges and forwards.

import assert from 'node:assert/strict'
import test from 'node:test'

import { ViewOnceDownloader } from '../dist/esm/services/view-once-download.js'

const GOOD_KEY = new Uint8Array(32).fill(7)
const BAD_KEY = new Uint8Array(16).fill(9)
const CHAT = '628111@s.whatsapp.net'

test('item 24: a mediaKey flip after selection cannot defeat the pinned snapshot', async () => {
	const calls = []
	const downloader = new ViewOnceDownloader(async (request) => {
		calls.push(request)
		return new Uint8Array([1, 2, 3])
	})
	downloader.recentMessages.remember({
		id: 'm1',
		chatId: CHAT,
		from: CHAT,
		fromMe: false,
		timestamp: 1700000000,
		viewOnce: 'v2',
		content: { image: { viewOnce: true, mediaKey: GOOD_KEY, url: 'https://mmg.whatsapp.net/stored' } }
	})
	let keyReads = 0
	const media = { viewOnce: true, url: 'https://mmg.whatsapp.net/flip' }
	Object.defineProperty(media, 'mediaKey', {
		enumerable: true,
		get() {
			keyReads += 1
			// Baseline reads the key at selection, the store copy,
			// the recovery check, and only then snapshots it for
			// the download (the seventh read); the pinned snapshot
			// is taken at selection, well before that.
			return keyReads <= 6 ? GOOD_KEY : BAD_KEY
		}
	})
	const message = {
		id: 'm1',
		chatId: CHAT,
		from: CHAT,
		fromMe: false,
		timestamp: 1700000000,
		viewOnce: 'v2',
		content: { image: media }
	}
	const result = await downloader.downloadViewOnce(message)
	assert.equal(result.data.length, 3)
	assert.equal(calls.length, 1)
	assert.deepEqual(calls[0].mediaKey, GOOD_KEY, 'the port received the key the selection judged')
	assert.equal(calls[0].url, 'https://mmg.whatsapp.net/flip')
})

test('item 24 control: a plain good key still downloads, a plain bad key still fails closed', async () => {
	const downloader = new ViewOnceDownloader(async () => new Uint8Array([1]))
	const good = {
		id: 'm2',
		chatId: CHAT,
		from: CHAT,
		fromMe: false,
		timestamp: 1700000000,
		viewOnce: 'v2',
		content: { image: { viewOnce: true, mediaKey: GOOD_KEY, url: 'https://mmg.whatsapp.net/x' } }
	}
	assert.equal((await downloader.downloadViewOnce(good)).data.length, 1)
	const bad = {
		id: 'm3',
		chatId: CHAT,
		from: CHAT,
		fromMe: false,
		timestamp: 1700000000,
		viewOnce: 'v2',
		content: { image: { viewOnce: true, mediaKey: BAD_KEY, url: 'https://mmg.whatsapp.net/x' } }
	}
	await assert.rejects(
		() => downloader.downloadViewOnce(bad),
		(err) => err && err.code === 'runtime/view-once-key-missing'
	)
})
