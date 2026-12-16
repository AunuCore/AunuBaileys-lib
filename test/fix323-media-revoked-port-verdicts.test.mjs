// fix323-media-revoked-port-verdicts.test.mjs — batch 3.0.23
// items 72 + 100 (HB-1004 addenda 218 + 235): typeof verdicts
// accepted revoked callables as live ports, so dead ports
// passed construction and failed later misclassified (or, for
// the tap allow, silently). Construction now probes liveness.
// Trials fail without the fix; controls pin live ports.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { MediaService } from '../dist/esm/services/media.js'
import { PhotoReactions, ReactionTapWatcher } from '../dist/esm/services/photo-reactions.js'
import { buildSoundSticker, sendSoundSticker } from '../dist/esm/services/sound-sticker.js'
import { buildSticker, sendSticker } from '../dist/esm/services/sticker.js'
import { ViewOnceDownloader } from '../dist/esm/services/view-once-download.js'

const hasCode = (code) => (err) => err instanceof KernelError && err.code === code
const revokedCallable = () => {
	const { proxy, revoke } = Proxy.revocable(() => {}, {})
	revoke()
	return proxy
}
const node = (tag, attrs = {}, content) => (content === undefined ? { tag, attrs } : { tag, attrs, content })
const goodPort = () => ({
	query: async () =>
		node('iq', { type: 'result' }, [node('media_conn', { auth: 'tok', ttl: '60' }, [node('host', { hostname: 'mmg.whatsapp.net' })])]),
	onNode: () => () => {},
	sendNode: () => {}
})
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

test('item 72: MediaService refuses a revoked fetch at construction, without burning failover', () => {
	assert.throws(() => new MediaService(goodPort(), undefined, { fetch: revokedCallable() }), hasCode('service/invalid-request'))
	assert.ok(new MediaService(goodPort(), undefined, { fetch: async () => ({ ok: true, status: 200 }) }))
})

test('item 100: MediaService refuses a revoked session query port at construction', () => {
	const port = { ...goodPort(), query: revokedCallable() }
	assert.throws(() => new MediaService(port, undefined, {}), hasCode('service/invalid-request'))
})

test('item 72: view-once and photo-reaction ports refuse revoked callables at construction', () => {
	assert.throws(() => new ViewOnceDownloader(revokedCallable()), hasCode('runtime/view-once-invalid-options'))
	assert.throws(
		() => new PhotoReactions({ upload: revokedCallable(), send: async () => {} }),
		hasCode('runtime/photo-reaction-invalid-options')
	)
	assert.throws(
		() => new PhotoReactions({ upload: async () => ({}), send: revokedCallable() }),
		hasCode('runtime/photo-reaction-invalid-options')
	)
	const source = { onReaction: () => () => {} }
	assert.throws(() => new ReactionTapWatcher(source, revokedCallable()), hasCode('runtime/reaction-tap-invalid-options'))
	assert.throws(
		() => new ReactionTapWatcher({ onReaction: revokedCallable() }, () => {}),
		hasCode('runtime/reaction-tap-invalid-options')
	)
})

test('item 100: the remaining media ports refuse revoked callables at construction', () => {
	assert.throws(
		() => new ViewOnceDownloader(async () => new Uint8Array(0), { getMessage: revokedCallable() }),
		hasCode('runtime/view-once-invalid-options')
	)
	const base = { upload: async () => ({}), send: async () => {} }
	assert.throws(() => new PhotoReactions({ ...base, sleep: revokedCallable() }), hasCode('runtime/photo-reaction-invalid-options'))
	assert.throws(
		() => new PhotoReactions({ ...base, convertToSticker: revokedCallable() }),
		hasCode('runtime/photo-reaction-invalid-options')
	)
	const source = { onReaction: () => () => {} }
	assert.throws(() => new ReactionTapWatcher(source, () => {}, { allow: revokedCallable() }), hasCode('runtime/reaction-tap-invalid-options'))
})

test('item 72: sticker builders and senders refuse revoked upload/send ports before any upload', async () => {
	await assert.rejects(buildSticker(revokedCallable(), vp8lWebP()), hasCode('service/sticker-no-upload'))
	await assert.rejects(buildSoundSticker(revokedCallable(), vp8lWebP(), new Uint8Array([1])), hasCode('service/sound-sticker-no-upload'))
	let uploads = 0
	const countingUpload = async (bytes) => {
		uploads += 1
		return upload(bytes)
	}
	await assert.rejects(sendSticker({ send: revokedCallable() }, '628123@s.whatsapp.net', vp8lWebP(), countingUpload), hasCode('service/sticker-no-sender'))
	assert.equal(uploads, 0, 'the sender verdict lands before the upload')
	await assert.rejects(
		sendSoundSticker({ send: revokedCallable() }, '628123@s.whatsapp.net', vp8lWebP(), new Uint8Array([1]), countingUpload),
		hasCode('service/sound-sticker-no-sender')
	)
	assert.equal(uploads, 0)
})
