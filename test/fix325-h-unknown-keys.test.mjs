// fix325-h-unknown-keys.test.mjs — batch 3.0.25
// items 38, 113 (HB-729 addenda 18, 24): typo'd
// option keys were silently dropped across the media
// surfaces — `counts:1` sent 2 reactions, `ttlMS`
// kept view-once credentials for the 24h default,
// `maxSecond:1` let 2-second audio through. Every
// media options surface now refuses keys outside its
// recorded set. Trials fail without the fixes;
// controls pin the known keys.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { buildSocialPreview } from '../dist/esm/services/link-preview.js'
import { MediaService } from '../dist/esm/services/media.js'
import { PhotoReactions } from '../dist/esm/services/photo-reactions.js'
import { buildSoundSticker } from '../dist/esm/services/sound-sticker.js'
import { buildSticker } from '../dist/esm/services/sticker.js'
import { RecentMessageStore, ViewOnceDownloader } from '../dist/esm/services/view-once-download.js'

const hasCode = (code) => (err) => err instanceof KernelError && err.code === code
const sha = (bytes) => new Uint8Array(createHash('sha256').update(bytes).digest())

const mediaConnResult = (hosts) => ({
	tag: 'iq',
	attrs: { type: 'result' },
	content: [{ tag: 'media_conn', attrs: { auth: 'AUTH1', ttl: '3600' }, content: hosts.map((hostname) => ({ tag: 'host', attrs: { hostname } })) }]
})

const blobResp = (blob) => ({
	ok: true,
	status: 200,
	json: async () => ({}),
	arrayBuffer: async () => blob.buffer.slice(blob.byteOffset, blob.byteOffset + blob.byteLength),
	body: null,
	headers: { get: (n) => (n === 'content-length' ? String(blob.length) : null) }
})

const mkMedia = (options = {}) =>
	new MediaService({ query: async () => mediaConnResult(['mmg.whatsapp.net']) }, undefined, {
		fetch: async () => blobResp(new Uint8Array([1, 2, 3, 4])),
		timeoutMs: 5000,
		...options
	})

const webp = new Uint8Array(Buffer.from('524946461c000000574542505650384c0f0000002f09c002000000000000000000000000', 'hex'))
const key = { chat: '628111@s.whatsapp.net', id: 'M1' }
const goodDescriptor = (bytes) => ({
	url: 'https://mmg.whatsapp.net/v/x',
	mimetype: 'image/webp',
	fileSha256: sha(bytes),
	directPath: '/v/x'
})

// ---- item 38: MediaService, sticker, link-preview surfaces ------------------------------------------------

test('item 38: MediaService refuses an unknown constructor key', () => {
	assert.throws(() => mkMedia({ timeoutMS: 5000 }), hasCode('service/invalid-request'))
})

test('item 38: uploadMedia refuses an unknown option key', async () => {
	const svc = mkMedia()
	await assert.rejects(svc.uploadMedia(new Uint8Array([1]), { mediaType: 'image', newsleter: true }), hasCode('service/invalid-request'))
	svc.dispose()
})

test('item 38: downloadMedia refuses an unknown request key', async () => {
	const svc = mkMedia()
	const blob = new Uint8Array([1, 2, 3, 4])
	const h = sha(blob)
	await assert.rejects(
		svc.downloadMedia({ directPath: '/v/k', mediaType: 'image', fileSha256: h, fileEncSha256: h, directpath: '/v/k' }),
		hasCode('service/invalid-request')
	)
	svc.dispose()
})

test('item 38: buildSticker refuses an unknown build key', async () => {
	await assert.rejects(
		buildSticker(async (bytes) => goodDescriptor(bytes), webp, { packk: { packId: 'p' } }),
		hasCode('service/invalid-request')
	)
})

test('item 38: buildSocialPreview refuses an unknown input key', () => {
	assert.throws(
		() => buildSocialPreview({ text: 'hi https://example.com', url: 'https://example.com', titel: 'T' }),
		hasCode('content/social-preview-invalid-input')
	)
})

// ---- item 113: residual media option surfaces ---------------------------------------------------------------

test('item 113: sendStickerReaction refuses the counts typo', async () => {
	const reactions = new PhotoReactions({
		upload: async (bytes) => goodDescriptor(bytes),
		send: async () => {}
	})
	await assert.rejects(
		reactions.sendStickerReaction(key, webp, { counts: 1 }),
		(err) => err instanceof KernelError && /unrecognised key/.test(err.message)
	)
})

test('item 113: PhotoReactions refuses an unknown constructor key', () => {
	assert.throws(
		() => new PhotoReactions({ upload: async () => goodDescriptor(webp), send: async () => {}, portTimeoutMS: 5 }),
		(err) => err instanceof KernelError && /unrecognised key/.test(err.message)
	)
})

test('item 113: RecentMessageStore refuses the ttlMS typo', () => {
	assert.throws(() => new RecentMessageStore({ ttlMS: 1000 }), hasCode('runtime/recent-store-invalid-options'))
})

test('item 113: ViewOnceDownloader refuses an unknown option key', () => {
	assert.throws(
		() => new ViewOnceDownloader(async () => new Uint8Array([1]), { portTimeoutMS: 5 }),
		hasCode('runtime/view-once-invalid-options')
	)
})

test('item 113: buildSoundSticker refuses the maxSecond typo', async () => {
	const upload = async () => {
		throw new Error('upload must not run')
	}
	await assert.rejects(
		buildSoundSticker(upload, webp, new Uint8Array([1, 2, 3]), { maxSecond: 1 }),
		(err) => err instanceof KernelError && /unrecognised key/.test(err.message)
	)
})

test('item 113 control: the ttlMs key still bounds retention', () => {
	let now = 1_000_000
	const store = new RecentMessageStore({ ttlMs: 1000, now: () => now })
	const message = {
		id: 'M1',
		chatId: '628111@s.whatsapp.net',
		from: '628111@s.whatsapp.net',
		fromMe: false,
		timestamp: 1_700_000_000,
		content: { conversation: 'hi' }
	}
	store.remember(message)
	assert.ok(store.get('628111@s.whatsapp.net', 'M1'))
	now += 10_000
	assert.equal(store.get('628111@s.whatsapp.net', 'M1'), undefined)
})

test('item 38 control: known MediaService keys still construct', async () => {
	const svc = mkMedia({ customUploadHosts: ['cdn.example.com'] })
	const blob = new Uint8Array([1, 2, 3, 4])
	const h = sha(blob)
	const out = await svc.downloadMedia({ directPath: '/v/k', mediaType: 'image', fileSha256: h, fileEncSha256: h })
	assert.deepEqual(out, blob)
	svc.dispose()
})
