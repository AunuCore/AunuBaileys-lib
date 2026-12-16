// fix324-media-length-shape.test.mjs — batch 3.0.24 item
// 33 (HB-676 addendum 111): a non-number array `length`
// slipped every gate on the media surfaces — the copy
// budget went NaN (or negative-credit) and let an
// unbounded structure in, and iterator walks read the
// list as empty and resolved as a silent success. Every
// pin now judges the length shape, and the budgets
// refuse non-finite/negative charges. Trials fail
// without the fix; controls pin genuine lists.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { snapshotPlainValue } from '../dist/esm/services/content.js'
import { computeMediaEncSha256 } from '../dist/esm/services/media.js'
import { MediaService } from '../dist/esm/services/media.js'
import { PhotoReactions } from '../dist/esm/services/photo-reactions.js'
import { buildSoundSticker } from '../dist/esm/services/sound-sticker.js'
import { buildSticker } from '../dist/esm/services/sticker.js'
import { RecentMessageStore, ViewOnceDownloader } from '../dist/esm/services/view-once-download.js'

const hasCode = (code) => (err) => err instanceof KernelError && err.code === code

/** An array whose length trap answers `length` whatever the items are. */
const lyingArray = (items, length) =>
	new Proxy(items.slice(), {
		get(target, prop, receiver) {
			if (prop === 'length') {
				return length
			}

			return Reflect.get(target, prop, receiver)
		}
	})

const storedMessage = (content) => ({
	id: 'm1',
	chatId: '628123@s.whatsapp.net',
	from: '628123@s.whatsapp.net',
	fromMe: false,
	timestamp: 1_700_000_000,
	content
})

// ---- RecentMessageStore copy budget --------------------------------------------

test('item 33: a lying length cannot poison the recent-store copy budget', () => {
	const store = new RecentMessageStore()
	const big = Array.from({ length: 20_000 }, () => ({}))
	// Control: the big structure alone exceeds the node cap.
	assert.throws(() => store.remember(storedMessage({ b: big })), hasCode('runtime/recent-store-invalid-message'))
	// Trials: a NaN-poisoning or negative-credit length ahead of it.
	assert.throws(() => store.remember(storedMessage({ a: lyingArray([1, 2], 'x'), b: big })), hasCode('runtime/recent-store-invalid-message'))
	assert.throws(() => store.remember(storedMessage({ a: lyingArray([1, 2], -100_000), b: big })), hasCode('runtime/recent-store-invalid-message'))
	assert.equal(store.size, 0, 'nothing was retained behind the refusal')
	// Control: a genuine small message still stores.
	store.remember(storedMessage({ a: [1, 2] }))
	assert.equal(store.size, 1)
})

test('item 33: a lying placeholder-resend batch takes the structured refusal', () => {
	const downloader = new ViewOnceDownloader(async () => new Uint8Array([1]))
	assert.throws(() => downloader.onPlaceholderResend(lyingArray([storedMessage({ conversation: 'hi' })], 'x')), hasCode('runtime/view-once-invalid-input'))
	// Control: a genuine batch remembers.
	assert.equal(downloader.onPlaceholderResend([storedMessage({ conversation: 'hi' })]), 1)
})

// ---- PhotoReactions --------------------------------------------------------------

const webp = new Uint8Array(Buffer.from('524946461c000000574542505650384c0f0000002f09c002000000000000000000000000', 'hex'))
const key = { chat: '628111@s.whatsapp.net', id: 'M1' }
const good = (bytes = webp, extra = {}) => ({
	url: 'https://mmg.whatsapp.net/v/x',
	mimetype: 'image/webp',
	fileSha256: new Uint8Array(createHash('sha256').update(bytes).digest()),
	mediaKey: new Uint8Array(32).fill(2),
	directPath: '/v/x',
	width: 10,
	height: 12,
	...extra
})

test('item 33: a lying sticker list length is refused, not a silent zero-send', async () => {
	let sends = 0
	const reactions = new PhotoReactions({
		upload: async (bytes) => good(bytes),
		send: async () => {
			sends += 1
		}
	})
	await assert.rejects(reactions.sendStickerReaction(key, lyingArray([webp], 'x')), hasCode('runtime/photo-reaction-invalid-input'))
	assert.equal(sends, 0)
	// Control: the genuine list sends.
	assert.equal(await reactions.sendStickerReaction(key, [webp]), 1)
	assert.equal(sends, 1)
})

test('item 33: lying descriptor mentions and nested arrays are refused, not cloned empty', async () => {
	const withMentions = new PhotoReactions({
		upload: async (bytes) => good(bytes, { mentions: lyingArray(['628111@s.whatsapp.net'], 'x') }),
		send: async () => {}
	})
	await assert.rejects(withMentions.sendStickerReaction(key, webp), hasCode('runtime/photo-reaction-invalid-input'))

	const withQuoted = new PhotoReactions({
		upload: async (bytes) => good(bytes, { quoted: { m: lyingArray(['a', 'b'], 'x') } }),
		send: async () => {}
	})
	await assert.rejects(withQuoted.sendStickerReaction(key, webp), hasCode('runtime/photo-reaction-invalid-input'))

	// Control: genuine mentions ride the send.
	let sentMentions
	const healthy = new PhotoReactions({
		upload: async (bytes) => good(bytes, { mentions: ['628111@s.whatsapp.net'] }),
		send: async (_chat, content) => {
			sentMentions = content.sticker.mentions
		}
	})
	assert.equal(await healthy.sendStickerReaction(key, webp), 1)
	assert.deepEqual(sentMentions, ['628111@s.whatsapp.net'])
})

// ---- sticker / sound-sticker -------------------------------------------------------

const chunk = (cc, data) => {
	const out = new Uint8Array(8 + data.length + (data.length % 2))
	for (let i = 0; i < 4; i++) {
		out[i] = cc.charCodeAt(i)
	}

	new DataView(out.buffer).setUint32(4, data.length, true)
	out.set(data, 8)
	return out
}
// Batch 3.0.25 amendment (item 210): one image-data
// byte past the VP8L header.
const vp8lWebP = () => {
	const data = new Uint8Array(6)
	data[0] = 0x2f
	new DataView(data.buffer).setUint32(1, 7 | (7 << 14), true)
	const body = chunk('VP8L', data)
	const out = new Uint8Array(12 + body.length)
	out.set([0x52, 0x49, 0x46, 0x46])
	new DataView(out.buffer).setUint32(4, 4 + body.length, true)
	out.set([0x57, 0x45, 0x42, 0x50], 8)
	out.set(body, 12)
	return out
}

const descriptorUpload = (counter) => async (bytes) => {
	counter.count += 1
	return {
		url: 'https://mmg.whatsapp.net/v/abc',
		directPath: '/v/abc',
		fileSha256: new Uint8Array(createHash('sha256').update(bytes).digest()),
		// Batch 3.0.25 amendment (item 76): the enc hash is
		// the one this mediaKey produces over the bytes.
		fileEncSha256: computeMediaEncSha256(new Uint8Array(32), 'sticker', bytes),
		mediaKey: new Uint8Array(32),
		mediaKeyTimestamp: 1_700_000_000
	}
}

test('item 33: lying sticker mentions and upload hosts are refused before any upload', async () => {
	const counter = { count: 0 }
	await assert.rejects(
		buildSticker(descriptorUpload(counter), vp8lWebP(), { mentions: lyingArray(['628111@s.whatsapp.net'], 'x') }),
		hasCode('service/invalid-request')
	)
	await assert.rejects(
		buildSticker(descriptorUpload(counter), vp8lWebP(), undefined, { allowedUploadHosts: lyingArray(['bad host!'], 'x') }),
		hasCode('service/invalid-request')
	)
	assert.equal(counter.count, 0, 'no upload landed behind the refusals')
	// Controls: genuine mentions and hosts build.
	const ok = await buildSticker(descriptorUpload(counter), vp8lWebP(), { mentions: ['628111@s.whatsapp.net'] }, { allowedUploadHosts: ['mmg.whatsapp.net'] })
	assert.ok(ok.protoBytes.length > 0)
	assert.equal(counter.count, 1)
})

test('item 33: lying sound-sticker hosts are refused before any upload', async () => {
	const counter = { count: 0 }
	await assert.rejects(
		buildSoundSticker(descriptorUpload(counter), vp8lWebP(), new Uint8Array([1]), undefined, { allowedUploadHosts: lyingArray(['bad host!'], 'x') }),
		hasCode('service/invalid-request')
	)
	assert.equal(counter.count, 0)
})

// ---- MediaService custom hosts -------------------------------------------------------

test('item 33: lying customUploadHosts refuse construction instead of vanishing', () => {
	const port = { query: async () => ({ tag: 'iq', attrs: { type: 'result' }, content: [] }) }
	const fetchFn = async () => ({ ok: true, status: 200, headers: { get: () => null }, body: null, json: async () => ({}) })
	assert.throws(
		() => new MediaService(port, undefined, { fetch: fetchFn, customUploadHosts: lyingArray(['bad host!'], 'x') }),
		hasCode('service/invalid-request')
	)
	// Controls: a genuine bad entry refuses too; a genuine host constructs.
	assert.throws(() => new MediaService(port, undefined, { fetch: fetchFn, customUploadHosts: ['bad host!'] }), hasCode('service/invalid-request'))
	const svc = new MediaService(port, undefined, { fetch: fetchFn, customUploadHosts: ['mmg.whatsapp.net'] })
	svc.dispose()
})

// ---- content snapshot (item 33 budget site) -------------------------------------------

test('item 33: a lying array length refuses the content snapshot instead of emptying it', () => {
	assert.throws(() => snapshotPlainValue({ m: lyingArray(['a', 'b'], 'x') }), hasCode('content/invalid-shape'))
	assert.throws(() => snapshotPlainValue({ m: lyingArray(['a', 'b'], -3) }), hasCode('content/invalid-shape'))
	assert.deepEqual(snapshotPlainValue({ m: ['a', 'b'] }), { m: ['a', 'b'] })
})
