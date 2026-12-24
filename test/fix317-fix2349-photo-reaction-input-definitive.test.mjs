// fix2349 (HB-676 addendum 267): a lawful sticker list, or
// a lawful target key record, carrying a definitive
// refusal field still prepared and sent the reaction.
// Each now refuses its path's verdict
// (photo-reaction-invalid-input / -invalid-key), the
// error-only verdicts; empty refusal fields stay lawful.
// Fully offline.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { PhotoReactions } from '../dist/esm/services/photo-reactions.js'

const WEBP = new Uint8Array(Buffer.from('524946461c000000574542505650384c0f0000002f09c002000000000000000000000000', 'hex'))
const hasCode = (code) => (err) => err && err.code === code
const makeReactions = (sent) =>
	new PhotoReactions({
		upload: async (bytes) => ({
			url: 'https://mmg.whatsapp.net/x',
			mimetype: 'image/webp',
			fileSha256: new Uint8Array(createHash('sha256').update(bytes).digest()),
			mediaKey: new Uint8Array(32)
		}),
		send: async () => {
			sent.count += 1
		},
		sleep: async () => {}
	})
const makeKey = () => ({ chat: '123@g.us', id: 'TARGET' })

test('fix2349 control: clean and empty-refusal list and key still send', async () => {
	for (const refusal of [{}, { error: '', errors: [], acknowledged: true }, { error: 0 }]) {
		const sent = { count: 0 }
		const reactions = makeReactions(sent)
		const result = await reactions.sendStickerReaction(
			Object.assign(makeKey(), refusal),
			Object.assign([WEBP], refusal)
		)
		assert.equal(result, 1)
		assert.equal(sent.count, 1)
		reactions.dispose()
	}
})

test('fix2349: a definitive sticker list refuses invalid-input and sends nothing', async () => {
	for (const refusal of [{ error: 'list failed' }, { acknowledged: false }, { errors: [{ message: 'list failed' }] }]) {
		const sent = { count: 0 }
		const reactions = makeReactions(sent)
		await assert.rejects(
			() => reactions.sendStickerReaction(makeKey(), Object.assign([WEBP], refusal)),
			hasCode('runtime/photo-reaction-invalid-input')
		)
		assert.equal(sent.count, 0)
		reactions.dispose()
	}
})

test('fix2349: a definitive key record refuses invalid-key and sends nothing', async () => {
	for (const refusal of [{ error: 'key failed' }, { acknowledged: false }]) {
		const sent = { count: 0 }
		const reactions = makeReactions(sent)
		await assert.rejects(
			() => reactions.sendStickerReaction(Object.assign(makeKey(), refusal), [WEBP]),
			hasCode('runtime/photo-reaction-invalid-key')
		)
		assert.equal(sent.count, 0)
		reactions.dispose()
	}
})

test('fix2349 contrast: error-only list and key keep their verdicts', async () => {
	const sent = { count: 0 }
	const reactions = makeReactions(sent)
	await assert.rejects(
		() => reactions.sendStickerReaction(makeKey(), { error: 'list failed' }),
		hasCode('runtime/photo-reaction-invalid-input')
	)
	await assert.rejects(
		() => reactions.sendStickerReaction({ error: 'key failed' }, [WEBP]),
		hasCode('runtime/photo-reaction-invalid-key')
	)
	assert.equal(sent.count, 0)
	reactions.dispose()
})
