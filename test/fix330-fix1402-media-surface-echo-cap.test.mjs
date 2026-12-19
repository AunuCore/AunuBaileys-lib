// fix1402 (HB-982 addendum 180): media-surface errors echoed an
// unrecognised key or a rejected value whole — a 100k-char key
// rode verbatim into the error message and its structured
// context. Every echo on the media surfaces is now capped at
// 512 well-formed code units. Trials fail without the fix;
// controls pin the short echoes.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { computeMediaEncSha256, MediaService } from '../dist/esm/services/media.js'
import { repacketizeOggOpusToCode3 } from '../dist/esm/services/ogg-opus.js'
import { PhotoReactions, ReactionTapWatcher } from '../dist/esm/services/photo-reactions.js'
import { buildSocialPreview } from '../dist/esm/services/link-preview.js'
import { buildSoundSticker } from '../dist/esm/services/sound-sticker.js'
import { buildMusicAllowlist, buildMusicMessage, parseMusicUrlHost } from '../dist/esm/services/status-stickers.js'
import { buildSticker } from '../dist/esm/services/sticker.js'
import { RecentMessageStore, ViewOnceDownloader } from '../dist/esm/services/view-once-download.js'

const HUGE = 'k'.repeat(100_000)
const KEY32 = new Uint8Array(32).fill(7)

const attempt = async (fn) => {
	try {
		return { ok: true, value: await fn() }
	} catch (err) {
		return { ok: false, err }
	}
}

const assertCapped = (result, contextField) => {
	assert.equal(result.ok, false, 'the call must refuse')
	const err = result.err
	assert.equal(typeof err.code, 'string', 'the refusal is structured')
	assert.ok(err.message.length < 1000, `message must be capped, got ${err.message.length} chars`)
	if (contextField !== undefined) {
		const echoed = err.context?.[contextField]
		assert.equal(typeof echoed, 'string', `context.${contextField} carries the capped echo`)
		assert.ok(echoed.length <= 512, `context.${contextField} must be capped at 512, got ${echoed.length}`)
	}
}

const fakePort = { query: async () => ({ tag: 'iq', attrs: { type: 'result' }, content: [] }) }
const makeService = () => new MediaService(fakePort)

test('fix1402: MediaService options echo a capped unknown key', async () => {
	assertCapped(await attempt(() => new MediaService(fakePort, undefined, { [HUGE]: 1 })), 'key')
})

test('fix1402: uploadMedia options echo a capped unknown key', async () => {
	const svc = makeService()
	assertCapped(await attempt(() => svc.uploadMedia(new Uint8Array([1]), { mediaType: 'image', [HUGE]: 1 })), 'key')
	svc.dispose?.()
})

test('fix1402: downloadMedia request echoes a capped unknown key', async () => {
	const svc = makeService()
	assertCapped(await attempt(() => svc.downloadMedia({ [HUGE]: 1 })), 'key')
	svc.dispose?.()
})

test('fix1402: computeMediaEncSha256 echoes a capped media type', async () => {
	assertCapped(await attempt(() => computeMediaEncSha256(KEY32, HUGE, new Uint8Array([1]))), 'mediaType')
})

test('fix1402: uploadMedia echoes a capped unknown media type', async () => {
	const svc = makeService()
	assertCapped(await attempt(() => svc.uploadMedia(new Uint8Array([1]), { mediaType: HUGE })), 'mediaType')
	svc.dispose?.()
})

test('fix1402: downloadMedia echoes a capped unknown media type', async () => {
	const svc = makeService()
	assertCapped(
		await attempt(() =>
			svc.downloadMedia({ mediaType: HUGE, mediaKey: KEY32, directPath: '/v/x', url: 'https://mmg.whatsapp.net/v/x' })
		),
		'mediaType'
	)
	svc.dispose?.()
})

test('fix1402: ViewOnceDownloader options echo a capped unknown key', async () => {
	assertCapped(await attempt(() => new ViewOnceDownloader(async () => new Uint8Array([1]), { [HUGE]: 1 })), 'key')
})

test('fix1402: RecentMessageStore options echo a capped unknown key', async () => {
	assertCapped(await attempt(() => new RecentMessageStore({ [HUGE]: 1 })), 'key')
})

test('fix1402: sticker uploadOptions echo a capped unknown key', async () => {
	assertCapped(await attempt(() => buildSticker(async () => ({}), new Uint8Array([1]), undefined, { [HUGE]: 1 })), 'key')
})

test('fix1402: sound sticker uploadOptions echo a capped unknown key', async () => {
	assertCapped(
		await attempt(() => buildSoundSticker(async () => ({}), new Uint8Array([1]), new Uint8Array([1]), undefined, { [HUGE]: 1 })),
		'key'
	)
})

test('fix1402: PhotoReactions options echo a capped unknown key', async () => {
	assertCapped(
		await attempt(() => new PhotoReactions({ upload: async () => ({}), send: async () => {}, [HUGE]: 1 })),
		'key'
	)
})

const sha = (bytes) => new Uint8Array(createHash('sha256').update(bytes).digest())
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

test('fix1402: a rejected reaction count echoes capped', async () => {
	const reactions = new PhotoReactions({
		upload: async (bytes) => ({
			url: 'https://mmg.whatsapp.net/v/s1',
			directPath: '/v/s1',
			mimetype: 'image/webp',
			fileSha256: sha(bytes),
			mediaKey: KEY32
		}),
		send: async () => {},
		sleep: async () => {}
	})
	assertCapped(
		await attempt(() => reactions.sendStickerReaction({ chat: '628123@s.whatsapp.net', id: 'M1' }, WEBP, { count: HUGE })),
		'count'
	)
	reactions.dispose?.()
})

test('fix1402: a rejected cooldown value echoes capped', async () => {
	assertCapped(
		await attempt(
			() =>
				new ReactionTapWatcher({ onReaction: () => () => {} }, () => {}, {
					cooldownMs: HUGE
				})
		),
		'delayMs'
	)
})

test('fix1402: social preview input echoes a capped unknown key', async () => {
	assertCapped(
		await attempt(() => buildSocialPreview({ text: 'hi', url: 'https://example.test/x', [HUGE]: 1 })),
		'key'
	)
})

test('fix1402: a rejected framesPerPacket echoes capped', async () => {
	assertCapped(await attempt(() => repacketizeOggOpusToCode3(new Uint8Array([1, 2, 3, 4]), HUGE)), 'framesPerPacket')
})

test('fix1402: a rejected music allowlist host echoes capped', async () => {
	assertCapped(await attempt(() => buildMusicAllowlist([HUGE])), 'host')
})

test('fix1402: a rejected music url echoes capped', async () => {
	assertCapped(await attempt(() => parseMusicUrlHost(`https://[::1/${'a'.repeat(60_000)}`)), 'url')
})

test('fix1402: a disallowed music host echoes capped', async () => {
	const longHost = `${'a'.repeat(600)}.test`
	assertCapped(
		await attempt(() =>
			buildMusicMessage({ title: 'Song', url: `https://${longHost}/track` }, { allowedHosts: ['example.test'] })
		),
		'host'
	)
})

test('fix1402: an astral character at the cap boundary manufactures no replacement char', async () => {
	const boundaryKey = `${'a'.repeat(511)}😀${'b'.repeat(100)}`
	const result = await attempt(() => new MediaService(fakePort, undefined, { [boundaryKey]: 1 }))
	assert.equal(result.ok, false)
	assert.ok(!result.err.message.includes('\uFFFD'), 'the capped echo must not manufacture U+FFFD')
	assert.ok(!result.err.context.key.includes('\uFFFD'), 'the capped context echo must not manufacture U+FFFD')
	assert.ok(result.err.context.key.length <= 512)
})

test('fix1402 control: a short unknown key still echoes whole', async () => {
	const result = await attempt(() => new MediaService(fakePort, undefined, { typoKey: 1 }))
	assert.equal(result.ok, false)
	assert.ok(result.err.message.includes('typoKey'))
	assert.equal(result.err.context.key, 'typoKey')
})
