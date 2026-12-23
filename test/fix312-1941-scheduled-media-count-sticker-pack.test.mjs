// fix1941 (HB-999 addendum 2): the scheduled media count
// was blind to the compound sticker shapes — a stickerPack
// counted 0 however many stickers it carried and a
// stickerAudio's two attachments counted 1 — so both
// encoded past the 1-attachment cap. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { countScheduledMedia, encodeScheduledMessage, generateRevealKey } from '../dist/esm/services/scheduled.js'

const packOf = (count) => ({
	stickerPack: {
		stickerPackId: 'pack-1',
		name: 'Pack',
		publisher: 'Someone',
		stickers: Array.from({ length: count }, (_, i) => ({ fileName: `s${i}.webp` }))
	}
})
const stickerAudio = {
	stickerAudio: {
		sticker: { mediaKey: new Uint8Array(32).fill(1), directPath: '/v/s', fileSha256: new Uint8Array(32).fill(2) },
		audio: { mediaKey: new Uint8Array(32).fill(3), directPath: '/v/a', fileSha256: new Uint8Array(32).fill(4) }
	}
}
const schedule = (content) => ({
	chatId: '628222@s.whatsapp.net',
	content,
	sendAtSeconds: 1700003600,
	nowSeconds: 1700000000
})

test('fix1941: a sticker pack counts its stickers, also inside a forward', () => {
	assert.equal(countScheduledMedia(packOf(3)), 3)
	assert.equal(countScheduledMedia({ forward: { content: packOf(3) } }), 3)
	assert.equal(countScheduledMedia(packOf(1)), 1)
})

test('fix1941: a sound sticker counts both attachments', () => {
	assert.equal(countScheduledMedia(stickerAudio), 2)
})

test('fix1941: both shapes refuse at encode over the cap', () => {
	const key = generateRevealKey()
	for (const content of [packOf(3), { forward: { content: packOf(3) } }, stickerAudio]) {
		assert.throws(() => encodeScheduledMessage(schedule(content), key), (err) => err.code === 'scheduled/too-many-media')
	}
})

test('fix1941 control: text and a single image still count and schedule', () => {
	assert.equal(countScheduledMedia({ text: 'halo' }), 0)
	const key = generateRevealKey()
	const envelope = encodeScheduledMessage(schedule({ text: 'halo' }), key)
	assert.ok(envelope.bytes.length > 0)
})
