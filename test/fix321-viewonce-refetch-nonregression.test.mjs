// fix321-viewonce-refetch-nonregression.test.mjs — batch 3.0.21
// item 21 (HB-1007 addendum 10): a re-fetch answering an empty
// stub with the right identity was accepted outright — it
// overwrote the marked original in the recent store and flipped
// the verdict from view-once-key-missing to view-once-no-media.
// A re-fetch is now accepted only when it is sufficient or not
// worse than the copy it replaces (media slot, mark, and content
// payload preserved).

import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { ViewOnceDownloader } from '../dist/esm/services/view-once-download.js'

const KEY = new Uint8Array(32).fill(7)
const CHAT = '628111@s.whatsapp.net'
const markedNoKey = () => ({
	id: 'm1',
	chatId: CHAT,
	from: CHAT,
	fromMe: false,
	timestamp: 1700000000,
	viewOnce: 'v2',
	content: { image: { viewOnce: true } }
})
const emptyStub = () => ({
	id: 'm1',
	chatId: CHAT,
	from: CHAT,
	fromMe: false,
	timestamp: 1700000000,
	content: {}
})
const complete = () => ({
	id: 'm1',
	chatId: CHAT,
	from: CHAT,
	fromMe: false,
	timestamp: 1700000000,
	viewOnce: 'v2',
	content: { image: { viewOnce: true, mediaKey: KEY, url: 'https://mmg.whatsapp.net/x' } }
})
const hasCode = (code) => (err) => err instanceof KernelError && err.code === code

test('item 21: an empty-stub re-fetch no longer replaces the marked original', async () => {
	const downloader = new ViewOnceDownloader(async () => new Uint8Array([1]), { getMessage: async () => emptyStub() })
	await assert.rejects(() => downloader.downloadViewOnce(markedNoKey()), hasCode('runtime/view-once-key-missing'))
	const stored = downloader.recentMessages.get(CHAT, 'm1')
	assert.ok(stored, 'the original copy is still remembered')
	assert.ok(stored.content.image, 'the marked media slot survived in the store')
	assert.equal(stored.viewOnce, 'v2')
})

test('item 21 controls: a sufficient re-fetch downloads, a stub-to-marked re-fetch progresses', async () => {
	const whole = new ViewOnceDownloader(async () => new Uint8Array([1, 2, 3]), { getMessage: async () => complete() })
	assert.equal((await whole.downloadViewOnce(markedNoKey())).data.length, 3)
	const progressing = new ViewOnceDownloader(async () => new Uint8Array([1]), { getMessage: async () => markedNoKey() })
	await assert.rejects(
		() => progressing.downloadViewOnce(emptyStub()),
		hasCode('runtime/view-once-key-missing'),
		'a re-fetch that gains a marked media slot over a bare stub is progress, not regression'
	)
})
