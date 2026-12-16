// fix325-h-descriptor-encsha.test.mjs — batch
// 3.0.25 item 76 (HB-1043 addendum 12): upload
// descriptors were judged on their plaintext hash
// alone — a descriptor whose fileEncSha256 did not
// match its own mediaKey over the uploaded bytes
// sailed through and only failed at the receiver.
// The enc hash is now recomputed and compared on
// the sticker, sound-sticker and photo-reaction
// surfaces. Trials fail without the fix; controls
// pin correct enc hashes and keyless descriptors.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { computeMediaEncSha256 } from '../dist/esm/services/media.js'
import { PhotoReactions } from '../dist/esm/services/photo-reactions.js'
import { buildSticker } from '../dist/esm/services/sticker.js'

const sha = (bytes) => new Uint8Array(createHash('sha256').update(bytes).digest())

const webp = new Uint8Array(Buffer.from('524946461c000000574542505650384c0f0000002f09c002000000000000000000000000', 'hex'))
const key = { chat: '628111@s.whatsapp.net', id: 'M1' }
const mediaKey = new Uint8Array(32).fill(2)

const descriptorWith = (bytes, encSha) => ({
	url: 'https://mmg.whatsapp.net/v/x',
	mimetype: 'image/webp',
	fileSha256: sha(bytes),
	fileEncSha256: encSha,
	mediaKey,
	directPath: '/v/x',
	width: 10,
	height: 12
})

test('item 76: buildSticker refuses a descriptor whose enc hash betrays its mediaKey', async () => {
	const wrongEnc = sha(new Uint8Array([42]))
	await assert.rejects(
		buildSticker(async (bytes) => descriptorWith(bytes, wrongEnc), webp),
		(err) => err instanceof KernelError
	)
})

test('item 76: photo reactions refuse a descriptor whose enc hash betrays its mediaKey', async () => {
	let sends = 0
	const reactions = new PhotoReactions({
		upload: async (bytes) => descriptorWith(bytes, sha(new Uint8Array([42]))),
		send: async () => {
			sends += 1
		}
	})
	await assert.rejects(reactions.sendStickerReaction(key, webp), (err) => err instanceof KernelError)
	assert.equal(sends, 0)
})

test('item 76 control: a correct enc hash still builds', async () => {
	const built = await buildSticker(
		async (bytes) => descriptorWith(bytes, computeMediaEncSha256(mediaKey, 'sticker', bytes)),
		webp
	)
	assert.equal(built.info.width, 10)
})

test('item 76 control: a keyless descriptor keeps the plaintext verdict', async () => {
	const built = await buildSticker(
		async (bytes) => ({
			url: 'https://mmg.whatsapp.net/v/x',
			mimetype: 'image/webp',
			fileSha256: sha(bytes),
			fileEncSha256: sha(bytes),
			directPath: '/v/x'
		}),
		webp
	)
	assert.equal(built.info.width, 10)
})
