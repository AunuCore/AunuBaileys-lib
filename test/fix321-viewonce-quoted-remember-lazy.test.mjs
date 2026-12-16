// fix321-viewonce-quoted-remember-lazy.test.mjs — batch 3.0.21
// item 22 (HB-909 addendum 2): the quoted message was remembered
// eagerly, before the direct branch was tried — a quoted copy
// without identity failed the store's validation and killed a
// download the direct message fully satisfied, reintroducing
// through the store the failure class HB-909 removed from the
// re-fetch. The quoted copy is now remembered lazily, once the
// direct branch has failed to yield media.

import assert from 'node:assert/strict'
import test from 'node:test'

import { ViewOnceDownloader } from '../dist/esm/services/view-once-download.js'

const KEY = new Uint8Array(32).fill(7)
const CHAT = '628111@s.whatsapp.net'
const directGood = () => ({
	id: 'm1',
	chatId: CHAT,
	from: CHAT,
	fromMe: false,
	timestamp: 1700000000,
	viewOnce: 'v2',
	content: { image: { viewOnce: true, mediaKey: KEY, url: 'https://mmg.whatsapp.net/direct' } }
})
const quotedGood = () => ({
	id: 'q1',
	chatId: CHAT,
	from: CHAT,
	fromMe: false,
	timestamp: 1700000000,
	viewOnce: 'v2',
	content: { image: { viewOnce: true, mediaKey: KEY, url: 'https://mmg.whatsapp.net/quoted' } }
})
const replyStub = () => ({ id: 'm1', chatId: CHAT, from: CHAT, fromMe: false, timestamp: 1700000000, content: { text: 'reply' } })

test('item 22: an identity-less quoted copy no longer blocks a healthy direct download', async () => {
	const calls = []
	const downloader = new ViewOnceDownloader(async (request) => {
		calls.push(request)
		return new Uint8Array([1, 2, 3])
	})
	const result = await downloader.downloadViewOnce(directGood(), { content: {} })
	assert.equal(result.data.length, 3)
	assert.equal(calls.length, 1)
	assert.equal(calls[0].url, 'https://mmg.whatsapp.net/direct')
})

test('item 22 controls: the quoted path still downloads and is remembered once needed', async () => {
	const calls = []
	const downloader = new ViewOnceDownloader(async (request) => {
		calls.push(request)
		return new Uint8Array([4, 5, 6])
	})
	const result = await downloader.downloadViewOnce(replyStub(), quotedGood())
	assert.equal(result.data.length, 3)
	assert.equal(calls[0].url, 'https://mmg.whatsapp.net/quoted')
	assert.ok(downloader.recentMessages.get(CHAT, 'q1'), 'the quoted copy is remembered on the path that needed it')
})
