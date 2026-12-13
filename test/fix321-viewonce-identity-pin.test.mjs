// fix321-viewonce-identity-pin.test.mjs — batch 3.0.21 item 23
// (HB-1004 addendum 179): the recovery identity was re-read at
// every boundary — a chatId getter answering B for the eviction
// lookup and A for the store snapshot let an unusable copy evict
// the good copy of A, and the mirror flip hid the good copy from
// recovery. The identity is now pinned once at the download
// entry and threaded through lookup, remember, re-fetch, and
// recovery.

import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { ViewOnceDownloader } from '../dist/esm/services/view-once-download.js'

const KEY = new Uint8Array(32).fill(7)
const goodA = () => ({
	id: 'm1',
	chatId: 'chatA',
	from: 'chatA',
	fromMe: false,
	timestamp: 1700000000,
	viewOnce: 'v2',
	content: { image: { viewOnce: true, mediaKey: KEY, url: 'https://mmg.whatsapp.net/a' } }
})
const honestNoKeyA = () => ({
	id: 'm1',
	chatId: 'chatA',
	from: 'chatA',
	fromMe: false,
	timestamp: 1700000000,
	viewOnce: 'v2',
	content: { image: { viewOnce: true } }
})
const flipMsg = (first, rest) => {
	let reads = 0
	const message = {
		id: 'm1',
		from: 'chatA',
		fromMe: false,
		timestamp: 1700000000,
		viewOnce: 'v2',
		content: { image: { viewOnce: true } }
	}
	Object.defineProperty(message, 'chatId', {
		enumerable: true,
		get() {
			reads += 1
			return reads === 1 ? first : rest
		}
	})
	return message
}
const hasCode = (code) => (err) => err instanceof KernelError && err.code === code

test('item 23: a B-then-A chatId flip cannot evict the good copy of A', async () => {
	const downloader = new ViewOnceDownloader(async () => new Uint8Array([1, 2, 3]))
	downloader.recentMessages.remember(goodA())
	await assert.rejects(() => downloader.downloadViewOnce(flipMsg('chatB', 'chatA')), hasCode('runtime/view-once-key-missing'))
	const stored = downloader.recentMessages.get('chatA', 'm1')
	assert.ok(stored, 'the good copy of A survived')
	assert.equal(stored.content.image.url, 'https://mmg.whatsapp.net/a')
	const recovered = await downloader.downloadViewOnce(honestNoKeyA())
	assert.equal(recovered.data.length, 3, 'an honest later copy still recovers from the surviving good copy')
})

test('item 23: an A-then-B chatId flip still recovers from the good copy of A', async () => {
	const calls = []
	const downloader = new ViewOnceDownloader(async (request) => {
		calls.push(request)
		return new Uint8Array([1, 2, 3])
	})
	downloader.recentMessages.remember(goodA())
	const result = await downloader.downloadViewOnce(flipMsg('chatA', 'chatB'))
	assert.equal(result.data.length, 3)
	assert.equal(calls[0].url, 'https://mmg.whatsapp.net/a', 'recovery consulted the pinned identity')
})
