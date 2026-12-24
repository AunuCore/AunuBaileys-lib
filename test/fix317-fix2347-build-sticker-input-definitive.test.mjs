// fix2347 (HB-957 addendum 23): lawful buildSticker input
// material — the upload port, sticker bytes, options and
// pack records, mentions array, upload options, or
// allowedUploadHosts array — carrying a definitive
// refusal field still built and uploaded. Each now
// refuses its path's verdict (sticker-no-upload for the
// port, invalid-request for the rest); empty refusal
// fields stay lawful. Fully offline.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { computeMediaEncSha256 } from '../dist/esm/services/media.js'
import { buildSticker } from '../dist/esm/services/sticker.js'

const WEBP = new Uint8Array(Buffer.from('524946461c000000574542505650384c0f0000002f09c002000000000000000000000000', 'hex'))
const KEY = new Uint8Array(32).fill(7)
const sha256 = (bytes) => new Uint8Array(createHash('sha256').update(bytes).digest())
const hasCode = (code) => (err) => err && err.code === code
const makeUpload = () => async (bytes, mediaType) => ({
	url: 'https://mmg.whatsapp.net/m/sticker-x',
	fileSha256: sha256(bytes),
	fileEncSha256: computeMediaEncSha256(KEY, mediaType, bytes),
	mediaKey: KEY,
	directPath: '/m/sticker-x',
	mediaKeyTimestamp: 1700000000
})
const MENTION = '628111@s.whatsapp.net'

test('fix2347 control: clean and empty-refusal input still builds', async () => {
	for (const refusal of [{}, { error: '', errors: [], acknowledged: true }, { error: 0 }]) {
		const built = await buildSticker(
			Object.assign(makeUpload(), refusal),
			Object.assign(new Uint8Array(WEBP), refusal),
			{ pack: { packName: 'P', ...refusal }, mentions: Object.assign([MENTION], refusal) },
			{ allowedUploadHosts: Object.assign(['mmg.whatsapp.net'], refusal) }
		)
		assert.ok(built.protoBytes.length > 0)
		assert.deepEqual(built.sticker.mentions, [MENTION])
	}
})

test('fix2347: a definitive upload port refuses sticker-no-upload', async () => {
	for (const refusal of [{ error: 'upload failed' }, { acknowledged: false }]) {
		await assert.rejects(
			() => buildSticker(Object.assign(makeUpload(), refusal), WEBP),
			hasCode('service/sticker-no-upload')
		)
	}
})

test('fix2347: definitive bytes, options, pack, mentions, and host list refuse invalid-request', async () => {
	for (const refusal of [{ error: 'input failed' }, { acknowledged: false }]) {
		await assert.rejects(
			() => buildSticker(makeUpload(), Object.assign(new Uint8Array(WEBP), refusal)),
			hasCode('service/invalid-request')
		)
		await assert.rejects(
			() => buildSticker(makeUpload(), WEBP, { ...refusal }),
			hasCode('service/invalid-request')
		)
		await assert.rejects(
			() => buildSticker(makeUpload(), WEBP, { pack: { packName: 'P', ...refusal } }),
			hasCode('service/invalid-request')
		)
		await assert.rejects(
			() => buildSticker(makeUpload(), WEBP, { mentions: Object.assign([MENTION], refusal) }),
			hasCode('service/invalid-request')
		)
		await assert.rejects(
			() => buildSticker(makeUpload(), WEBP, undefined, { allowedUploadHosts: Object.assign(['mmg.whatsapp.net'], refusal) }),
			hasCode('service/invalid-request')
		)
	}
})

test('fix2347 contrast: an error-only upload port keeps the sticker-no-upload verdict', async () => {
	await assert.rejects(() => buildSticker({ error: 'upload failed' }, WEBP), hasCode('service/sticker-no-upload'))
})
