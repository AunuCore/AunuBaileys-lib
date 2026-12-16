// fix321-viewonce-caption-gate.test.mjs — batch 3.0.21 item 18
// (HB-1018 addendum 88): the caption gate stripped C0/C1 controls
// but let bidi overrides / zero-width marks ride into the result
// verbatim, and carried no length cap at all — a 1.000.000-char
// caption was returned whole. The gate now drops captions with
// bidi/zero-width marks and captions past the 65.536 preview-class
// cap; the download itself still stands.

import assert from 'node:assert/strict'
import test from 'node:test'

import { ViewOnceDownloader } from '../dist/esm/services/view-once-download.js'

const KEY = new Uint8Array(32).fill(7)
const voMsg = (caption) => ({
	id: 'm1',
	chatId: '628111@s.whatsapp.net',
	from: '628111@s.whatsapp.net',
	fromMe: false,
	timestamp: 1700000000,
	viewOnce: 'v2',
	content: { image: { viewOnce: true, mediaKey: KEY, url: 'https://mmg.whatsapp.net/x', caption } }
})
const download = (caption) => new ViewOnceDownloader(async () => new Uint8Array([1, 2, 3])).downloadViewOnce(voMsg(caption))

test('item 18: a bidi-override or zero-width caption is dropped, the download stands', async () => {
	for (const caption of ['halo\u202edunia', 'halo\u2066dunia', 'halo\u200bdunia', 'halo\u2060dunia']) {
		const result = await download(caption)
		assert.equal(result.data.length, 3)
		assert.equal(result.caption, undefined, `caption ${JSON.stringify(caption)} must be dropped`)
	}
})

test('item 18: an overlong caption is dropped at the 65.536 cap', async () => {
	const huge = await download('a'.repeat(1_000_000))
	assert.equal(huge.data.length, 3)
	assert.equal(huge.caption, undefined)
	const over = await download('a'.repeat(65_537))
	assert.equal(over.caption, undefined)
})

test('item 18 controls: ordinary captions, tab/newline, and the cap boundary still ride', async () => {
	assert.equal((await download('halo dunia')).caption, 'halo dunia')
	assert.equal((await download('baris satu\nbaris\tdua')).caption, 'baris satu\nbaris\tdua')
	assert.equal((await download('a'.repeat(65_536))).caption.length, 65_536)
})
