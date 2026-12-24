// fix2082 (HB-982 addendum 243): the view-once download port
// result was judged only for being non-empty bytes, then copied
// whole however large it was. A result past the 1 GiB media
// download ceiling now refuses runtime/view-once-invalid-response
// before the copy. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { ViewOnceDownloader } from '../dist/esm/services/view-once-download.js'

const msg = {
	id: 'm1',
	chatId: '628111@s.whatsapp.net',
	from: '628111@s.whatsapp.net',
	fromMe: false,
	timestamp: 1700000000,
	viewOnce: 'v2',
	content: { image: { mediaKey: new Uint8Array(32).fill(7), url: 'https://mmg.whatsapp.net/x', directPath: '/x' } }
}

test('fix2082: a port result past the download ceiling refuses before the copy', async () => {
	const downloader = new ViewOnceDownloader(async () => new Uint8Array(1024 * 1024 * 1024 + 1))
	await assert.rejects(
		() => downloader.downloadViewOnce(msg),
		(err) => err && err.code === 'runtime/view-once-invalid-response'
	)
	downloader.dispose()
})

test('fix2082 control: an ordinary port result still downloads', async () => {
	const downloader = new ViewOnceDownloader(async () => new Uint8Array([9, 9, 9]))
	const result = await downloader.downloadViewOnce(msg)
	assert.deepEqual([...result.data], [9, 9, 9])
	downloader.dispose()
})
