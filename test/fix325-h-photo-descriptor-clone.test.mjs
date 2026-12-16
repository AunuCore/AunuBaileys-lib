// fix325-h-photo-descriptor-clone.test.mjs — batch
// 3.0.25 items 101, 141 (HB-1073, HB-676 addendum
// 122): the descriptor clone truncated arrays past
// its key cap instead of refusing them, and a
// descriptor omitting width/height/fileLength rode
// to the encoder unstamped although the bytes prove
// all three. The clone now refuses oversize arrays,
// and omitted metadata is stamped from the computed
// bytes. Trials fail without the fixes; controls
// pin honest descriptors.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { PhotoReactions } from '../dist/esm/services/photo-reactions.js'

const hasCode = (code) => (err) => err instanceof KernelError && err.code === code
const sha = (bytes) => new Uint8Array(createHash('sha256').update(bytes).digest())

const webp = new Uint8Array(Buffer.from('524946461c000000574542505650384c0f0000002f09c002000000000000000000000000', 'hex'))
const key = { chat: '628111@s.whatsapp.net', id: 'M1' }

const baseDescriptor = (bytes, extra = {}) => ({
	url: 'https://mmg.whatsapp.net/v/x',
	mimetype: 'image/webp',
	fileSha256: sha(bytes),
	fileEncSha256: sha(bytes),
	directPath: '/v/x',
	...extra
})

test('item 141: a descriptor array past the clone cap is refused, not truncated', async () => {
	let sends = 0
	const reactions = new PhotoReactions({
		upload: async (bytes) => baseDescriptor(bytes, { width: 10, height: 12, quoted: { list: Array.from({ length: 300 }, () => 1) } }),
		send: async () => {
			sends += 1
		}
	})
	await assert.rejects(reactions.sendStickerReaction(key, webp), hasCode('runtime/photo-reaction-invalid-input'))
	assert.equal(sends, 0)
})

test('item 101: omitted width/height/fileLength are stamped from the bytes', async () => {
	const sent = []
	const reactions = new PhotoReactions({
		upload: async (bytes) => baseDescriptor(bytes),
		send: async (_chat, content) => {
			sent.push(content)
		}
	})
	assert.equal(await reactions.sendStickerReaction(key, webp), 1)
	assert.equal(sent.length, 1)
	assert.equal(sent[0].sticker.width, 10)
	assert.equal(sent[0].sticker.height, 12)
	assert.equal(sent[0].sticker.fileLength, webp.length)
	assert.notEqual(sent[0].sticker.isAnimated, true)
})

test('item 101 control: descriptor-stated dimensions still ride', async () => {
	const sent = []
	const reactions = new PhotoReactions({
		upload: async (bytes) => baseDescriptor(bytes, { width: 10, height: 12, fileLength: webp.length }),
		send: async (_chat, content) => {
			sent.push(content)
		}
	})
	assert.equal(await reactions.sendStickerReaction(key, webp), 1)
	assert.equal(sent[0].sticker.width, 10)
	assert.equal(sent[0].sticker.height, 12)
})
