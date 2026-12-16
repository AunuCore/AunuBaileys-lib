// fix323-media-shape-probe-guards.test.mjs — batch 3.0.23 item 71
// (HB-1004 addendum 217): Array.isArray/instanceof probes on
// revoked proxies threw raw TypeErrors across the media surface,
// and the media inspector degraded to a generic verdict. Trials
// fail without the fix; controls pin the structured verdicts.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { MediaService } from '../dist/esm/services/media.js'
import { getMediaType, inspectMediaDownload } from '../dist/esm/services/media-inspect.js'
import { oggOpusDurationSamples, parseOggOpusPackets, repacketizeOggOpusToCode3 } from '../dist/esm/services/ogg-opus.js'
import { buildSoundSticker, computeSoundSha256, stampSoundSha256IntoWebP } from '../dist/esm/services/sound-sticker.js'
import { buildMusicMessage, buildMusicSticker } from '../dist/esm/services/status-stickers.js'
import { buildSticker, inspectStickerWebp } from '../dist/esm/services/sticker.js'
import { buildStickerExifPayload, readWebpChunks, writeWebpExif } from '../dist/esm/services/sticker-exif.js'
import { RecentMessageStore } from '../dist/esm/services/view-once-download.js'

const hasCode = (code) => (err) => err instanceof KernelError && err.code === code
const structured = (err) => err instanceof KernelError && typeof err.code === 'string'
const revoked = (target) => {
	const { proxy, revoke } = Proxy.revocable(target, {})
	revoke()
	return proxy
}
const chunk = (cc, data) => {
	const out = new Uint8Array(8 + data.length + (data.length % 2))
	for (let i = 0; i < 4; i++) {
		out[i] = cc.charCodeAt(i)
	}
	new DataView(out.buffer).setUint32(4, data.length, true)
	out.set(data, 8)
	return out
}
const vp8lWebP = () => {
	const data = new Uint8Array(6) /* batch 3.0.25 item 210: VP8L data byte past the header */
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
const upload = async (bytes) => ({
	url: 'https://mmg.whatsapp.net/v/abc',
	directPath: '/v/abc',
	fileSha256: new Uint8Array(createHash('sha256').update(bytes).digest()),
	fileEncSha256: new Uint8Array(32).fill(7),
	mediaKey: new Uint8Array(32)
})
const node = (tag, attrs = {}, content) => (content === undefined ? { tag, attrs } : { tag, attrs, content })
const makeSvc = () => {
	const port = {
		query: async () =>
			node('iq', { type: 'result' }, [node('media_conn', { auth: 'tok', ttl: '60' }, [node('host', { hostname: 'mmg.whatsapp.net' })])]),
		onNode: () => () => {},
		sendNode: () => {}
	}
	return new MediaService(port, undefined, { fetch: async () => ({ ok: true, status: 200, json: async () => ({}), arrayBuffer: async () => new ArrayBuffer(0) }) })
}

test('item 71: revoked list options take the structured verdict at every builder', async () => {
	await assert.rejects(buildSticker(upload, vp8lWebP(), { mentions: revoked([]) }), hasCode('service/invalid-request'))
	await assert.rejects(buildSoundSticker(upload, vp8lWebP(), new Uint8Array([1]), { mentions: revoked([]) }), structured)
	assert.throws(() => buildStickerExifPayload({ packId: 'p1', emojis: revoked([]) }), hasCode('service/invalid-request'))
	const track = { title: 't', url: 'https://example.com/a.mp3' }
	assert.throws(() => buildMusicMessage(track, revoked({})), hasCode('content/sticker-invalid-input'))
	assert.throws(() => buildMusicSticker({ stickerRef: 's1', music: track }, revoked({})), hasCode('content/sticker-invalid-input'))
})

test('item 71: revoked byte values take the structured verdict at every byte gate', async () => {
	assert.throws(() => inspectStickerWebp(revoked(new Uint8Array(4))), hasCode('service/invalid-request'))
	assert.throws(() => computeSoundSha256(revoked(new Uint8Array(4))), hasCode('service/invalid-request'))
	assert.throws(() => stampSoundSha256IntoWebP(revoked(new Uint8Array(4)), 'a'.repeat(64)), structured)
	assert.throws(() => readWebpChunks(revoked(new Uint8Array(4))), hasCode('service/invalid-request'))
	assert.throws(() => writeWebpExif(vp8lWebP(), revoked(new Uint8Array(4))), hasCode('service/invalid-request'))
	assert.throws(() => parseOggOpusPackets(revoked(new Uint8Array(4))), structured)
	assert.throws(() => oggOpusDurationSamples(revoked(new Uint8Array(4))), structured)
	const passthrough = revoked(new Uint8Array(4))
	assert.equal(repacketizeOggOpusToCode3(passthrough), passthrough, 'a non-Ogg input keeps its passthrough, without a raw throw')
	const svc = makeSvc()
	await assert.rejects(svc.uploadMedia(revoked(new Uint8Array(4)), { mediaType: 'image' }), hasCode('service/invalid-request'))
	await assert.rejects(
		svc.uploadMedia(new Uint8Array([1, 2, 3]), { mediaType: 'image', mediaKey: revoked(new Uint8Array(32)) }),
		hasCode('service/invalid-request')
	)
	await assert.rejects(buildSoundSticker(upload, revoked(new Uint8Array(4)), new Uint8Array([1])), structured)
})

test('item 71: a revoked byte field inside a stored message takes the store verdict', () => {
	const store = new RecentMessageStore({})
	const message = {
		id: 'm1',
		chatId: '628123@s.whatsapp.net',
		from: '628123@s.whatsapp.net',
		fromMe: false,
		timestamp: 1_700_000_000,
		content: { imageMessage: { mediaKey: revoked(new Uint8Array(32)) } }
	}
	assert.throws(() => store.remember(message), hasCode('runtime/recent-store-invalid-message'))
})

test('item 71: the inspector keeps its specific verdict when a field cannot be probed', () => {
	const inspected = inspectMediaDownload({
		imageMessage: { mediaKey: revoked(new Uint8Array(32)), directPath: '/v/abc', fileSha256: revoked(new Uint8Array(32)) }
	})
	assert.equal(inspected.status, 'unavailable')
	assert.equal(inspected.reason, 'missing-media-key')
	assert.equal(inspected.mediaType, 'image')
	assert.equal(getMediaType({ imageMessage: { mediaKey: revoked(new Uint8Array(32)) } }), 'image')
	// Control: a short key earns the same specific verdict.
	const control = inspectMediaDownload({ imageMessage: { mediaKey: new Uint8Array(16), directPath: '/v/abc' } })
	assert.equal(control.reason, 'missing-media-key')
	assert.equal(control.mediaType, 'image')
})
