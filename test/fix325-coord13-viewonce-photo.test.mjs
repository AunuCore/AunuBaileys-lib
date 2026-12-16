// fix325-coord13-viewonce-photo.test.mjs — COORD13 (batch 3.0.25)
//
// Item 382 (HB-1004 addendum 305): the view-once eviction
//   verdict read the envelope mark ('v2' — usable, so
//   remember) and the store copy read it again
//   (undefined), so an unmarked copy overwrote the good
//   remembered one and the download failed
//   not-view-once. The envelope is now pinned at one
//   read and the pin rides into the stored copy.
// Item 383 (HB-676 addendum 141): a mid-loop
//   sendStickerReaction failure discarded how many
//   reactions were already sent, so a caller retry
//   duplicated them. The failure context now carries
//   sent + attempted (a structured failure keeps its
//   own code).
//
// Fully offline.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { PhotoReactions } from '../dist/esm/services/photo-reactions.js'
import { ViewOnceDownloader } from '../dist/esm/services/view-once-download.js'

const hasCode = (code) => (err) => err instanceof KernelError && err.code === code

// ---- item 382: envelope flip between eviction verdict and store copy ----------

const CHAT = '628111@s.whatsapp.net'
const MEDIA_KEY = new Uint8Array(32).fill(7)

const goodMessage = () => ({
	id: 'm1',
	chatId: CHAT,
	from: CHAT,
	fromMe: false,
	timestamp: 1_700_000_000,
	viewOnce: 'v2',
	content: { image: { mediaKey: MEDIA_KEY, url: 'https://mmg.whatsapp.net/x', directPath: '/x' } }
})

const flippingMessage = () => {
	let reads = 0
	const message = {
		id: 'm1',
		chatId: CHAT,
		from: CHAT,
		fromMe: false,
		timestamp: 1_700_000_000,
		content: { image: { mediaKey: MEDIA_KEY, url: 'https://mmg.whatsapp.net/x', directPath: '/x' } }
	}
	Object.defineProperty(message, 'viewOnce', {
		enumerable: true,
		get() {
			reads += 1
			return reads === 1 ? 'v2' : undefined
		}
	})
	return message
}

test('item 382 (HB-1004 add. 305): an envelope flipping after the eviction verdict does not overwrite the good copy', async () => {
	let downloads = 0
	const downloader = new ViewOnceDownloader(async () => {
		downloads += 1
		return new Uint8Array([9, 9, 9])
	})
	downloader.recentMessages.remember(goodMessage())
	const result = await downloader.downloadViewOnce(flippingMessage())
	assert.equal(downloads, 1, 'the download must run on the remembered marked copy')
	assert.deepEqual([...result.data], [9, 9, 9])
	const stored = downloader.recentMessages.get(CHAT, 'm1')
	assert.equal(stored.viewOnce, 'v2', 'the stored copy carries the pinned envelope mark')
	downloader.dispose()
})

test('item 382 control: a stable envelope downloads as before', async () => {
	let downloads = 0
	const downloader = new ViewOnceDownloader(async () => {
		downloads += 1
		return new Uint8Array([1])
	})
	const result = await downloader.downloadViewOnce(goodMessage())
	assert.equal(downloads, 1)
	assert.deepEqual([...result.data], [1])
	downloader.dispose()
})

test('item 382 control: a genuinely unmarked message still earns not-view-once', async () => {
	const downloader = new ViewOnceDownloader(async () => new Uint8Array([1]))
	const unmarked = goodMessage()
	delete unmarked.viewOnce
	await assert.rejects(() => downloader.downloadViewOnce(unmarked), hasCode('runtime/not-view-once'))
	downloader.dispose()
})

// ---- item 383: partial send progress --------------------------------------------

const sha = (bytes) => new Uint8Array(createHash('sha256').update(bytes).digest())
const KEY32 = new Uint8Array(32).fill(0x44)
const PEER = '628123@s.whatsapp.net'

const webpChunk = (fourCC, data) => {
	const out = new Uint8Array(8 + data.length + (data.length % 2))
	out.set(new TextEncoder().encode(fourCC), 0)
	new DataView(out.buffer).setUint32(4, data.length, true)
	out.set(data, 8)
	return out
}

const WEBP = (() => {
	const data = new Uint8Array(15)
	data[0] = 0x2f
	new DataView(data.buffer).setUint32(1, ((10 - 1) | ((12 - 1) << 14)) >>> 0, true)
	const chunkBytes = webpChunk('VP8L', data)
	const out = new Uint8Array(12 + chunkBytes.length)
	out.set(new TextEncoder().encode('RIFF'), 0)
	new DataView(out.buffer).setUint32(4, 4 + chunkBytes.length, true)
	out.set(new TextEncoder().encode('WEBP'), 8)
	out.set(chunkBytes, 12)
	return out
})()

const mkReactions = (send) =>
	new PhotoReactions({
		upload: async (bytes) => ({
			url: 'https://mmg.whatsapp.net/v/s1',
			directPath: '/v/s1',
			mimetype: 'image/webp',
			fileSha256: sha(bytes),
			mediaKey: KEY32
		}),
		send,
		sleep: async () => {}
	})

test('item 383 (HB-676 add. 141): a mid-loop send failure reports sent and attempted', async () => {
	let attempts = 0
	const reactions = mkReactions(async () => {
		attempts += 1
		if (attempts === 3) {
			throw new Error('send boom')
		}
	})
	await assert.rejects(
		() => reactions.sendStickerReaction({ chat: PEER, id: 'M1' }, WEBP, { count: 5 }),
		(err) =>
			err instanceof KernelError &&
			err.code === 'service/photo-reaction-send-failed' &&
			err.context?.sent === 2 &&
			err.context?.attempted === 3 &&
			err.context?.reason === 'send boom'
	)
	assert.equal(attempts, 3)
	reactions.dispose()
})

test('item 383 (HB-676 add. 141): a structured mid-loop failure keeps its code and gains the counts', async () => {
	let attempts = 0
	const reactions = mkReactions(async () => {
		attempts += 1
		if (attempts === 2) {
			throw new KernelError('service/custom-send', 'the send port refused', {})
		}
	})
	await assert.rejects(
		() => reactions.sendStickerReaction({ chat: PEER, id: 'M1' }, WEBP, { count: 4 }),
		(err) =>
			err instanceof KernelError && err.code === 'service/custom-send' && err.context?.sent === 1 && err.context?.attempted === 2
	)
	reactions.dispose()
})

test('item 383 control: a first-send failure reports zero sent', async () => {
	const reactions = mkReactions(async () => {
		throw new Error('send boom')
	})
	await assert.rejects(
		() => reactions.sendStickerReaction({ chat: PEER, id: 'M1' }, WEBP, { count: 3 }),
		(err) => err instanceof KernelError && err.context?.sent === 0 && err.context?.attempted === 1
	)
	reactions.dispose()
})

test('item 383 control: a clean run still returns the sent count', async () => {
	let sends = 0
	const reactions = mkReactions(async () => {
		sends += 1
	})
	const sent = await reactions.sendStickerReaction({ chat: PEER, id: 'M1' }, WEBP, { count: 3 })
	assert.equal(sent, 3)
	assert.equal(sends, 3)
	reactions.dispose()
})
