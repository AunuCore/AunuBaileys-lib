// fix2404 (HB-957 addendum 28): a lawful upload descriptor
// answering PhotoReactions — or its nested byte/array
// fields — carrying a definitive refusal field was
// accepted, cached for the 6-hour TTL, and sent. Each now
// refuses runtime/photo-reaction-invalid-upload, the
// error-only verdict, and nothing is cached or sent;
// empty refusal fields stay lawful. Fully offline.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { PhotoReactions } from '../dist/esm/services/photo-reactions.js'

const WEBP = new Uint8Array(Buffer.from('524946461c000000574542505650384c0f0000002f09c002000000000000000000000000', 'hex'))
const hasCode = (code) => (err) => err && err.code === code
const makeDescriptor = (bytes) => ({
	url: 'https://mmg.whatsapp.net/x',
	mimetype: 'image/webp',
	fileSha256: new Uint8Array(createHash('sha256').update(bytes).digest()),
	mediaKey: new Uint8Array(32),
	mentions: ['628111@s.whatsapp.net']
})
const makeReactions = (sent, mark) =>
	new PhotoReactions({
		upload: async (bytes) => {
			const descriptor = makeDescriptor(bytes)
			if (mark) {
				mark(descriptor)
			}
			return descriptor
		},
		send: async () => {
			sent.count += 1
		},
		sleep: async () => {}
	})
const makeKey = () => ({ chat: '123@g.us', id: 'TARGET' })

test('fix2404 control: clean and empty-refusal descriptors still send and cache', async () => {
	for (const refusal of [{}, { error: '', errors: [], acknowledged: true }, { error: 0 }]) {
		const sent = { count: 0 }
		const reactions = makeReactions(sent, (descriptor) => {
			Object.assign(descriptor, refusal)
			Object.assign(descriptor.fileSha256, refusal)
			Object.assign(descriptor.mediaKey, refusal)
			Object.assign(descriptor.mentions, refusal)
		})
		const result = await reactions.sendStickerReaction(makeKey(), [WEBP])
		assert.equal(result, 1)
		assert.equal(sent.count, 1)
		assert.equal(reactions.cachedUploads, 1)
		reactions.dispose()
	}
})

test('fix2404: a definitive descriptor or nested field refuses invalid-upload, uncached and unsent', async () => {
	for (const refusal of [{ error: 'upload failed' }, { acknowledged: false }, { errors: [{ message: 'upload failed' }] }]) {
		for (const mark of [
			(descriptor) => Object.assign(descriptor, refusal),
			(descriptor) => Object.assign(descriptor.fileSha256, refusal),
			(descriptor) => Object.assign(descriptor.mediaKey, refusal),
			(descriptor) => Object.assign(descriptor.mentions, refusal)
		]) {
			const sent = { count: 0 }
			const reactions = makeReactions(sent, mark)
			await assert.rejects(
				() => reactions.sendStickerReaction(makeKey(), [WEBP]),
				hasCode('runtime/photo-reaction-invalid-upload')
			)
			assert.equal(sent.count, 0)
			assert.equal(reactions.cachedUploads, 0)
			reactions.dispose()
		}
	}
})

test('fix2404 contrast: an error-only descriptor keeps the invalid-upload verdict', async () => {
	const sent = { count: 0 }
	const reactions = new PhotoReactions({
		upload: async () => ({ error: 'upload failed' }),
		send: async () => {
			sent.count += 1
		},
		sleep: async () => {}
	})
	await assert.rejects(
		() => reactions.sendStickerReaction(makeKey(), [WEBP]),
		hasCode('runtime/photo-reaction-invalid-upload')
	)
	assert.equal(sent.count, 0)
	reactions.dispose()
})
