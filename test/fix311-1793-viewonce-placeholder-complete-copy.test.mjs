// fix311-1793 — HB-795 addendum 130: a placeholder-resend
// batch carrying an incomplete copy then a complete copy
// of the same id deduped first-wins, so the store held the
// unusable copy and the later download failed key-missing.
// The usable copy now completes the kept slot. Offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { ViewOnceDownloader } from '../dist/esm/services/view-once-download.js'

const KEY = new Uint8Array(32).fill(9)

const stub = (id) => ({
	id,
	chatId: 'c1',
	from: '6281281@s.whatsapp.net',
	fromMe: false,
	timestamp: 1700000000,
	content: {}
})

const incomplete = (id) => ({
	id,
	chatId: 'c1',
	from: '6281281@s.whatsapp.net',
	fromMe: false,
	timestamp: 1700000000,
	content: { image: { viewOnce: true } }
})

const complete = (id) => ({
	id,
	chatId: 'c1',
	from: '6281281@s.whatsapp.net',
	fromMe: false,
	timestamp: 1700000000,
	content: { image: { mediaKey: KEY, url: 'https://mmg.whatsapp.net/dl/x', viewOnce: true } }
})

test('fix1793: incomplete-then-complete batch remembers the usable copy once', async () => {
	const downloader = new ViewOnceDownloader(async () => new Uint8Array([1, 2, 3]))
	const remembered = downloader.onPlaceholderResend([incomplete('m1'), complete('m1')])
	assert.equal(remembered, 1)
	const result = await downloader.downloadViewOnce(stub('m1'))
	assert.equal(result.data.length, 3)
})

test('fix1793 control: complete-then-incomplete still downloads', async () => {
	const downloader = new ViewOnceDownloader(async () => new Uint8Array([1, 2, 3]))
	const remembered = downloader.onPlaceholderResend([complete('m1'), incomplete('m1')])
	assert.equal(remembered, 1)
	const result = await downloader.downloadViewOnce(stub('m1'))
	assert.equal(result.data.length, 3)
})
