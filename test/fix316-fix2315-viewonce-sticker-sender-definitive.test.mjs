// fix2315 (HB-975 addendum 107): a lawful view-once sender
// function or sticker-reaction sender carrying definitive
// failure fields was accepted on both paths. Each now takes
// its own no-sender verdict before any send. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { sendStickerReaction, sendViewOnceText } from '../dist/esm/services/relay-extras.js'

const PEER = '628111@s.whatsapp.net'
const KEY = { chat: PEER, id: 'M1' }
const withFields = (value, fields) => Object.assign(value, fields)

test('fix2315 control: lawful senders deliver on both paths', async () => {
	const built = await sendViewOnceText(async () => {}, PEER, 'halo')
	assert.ok(built.protoBytes.length > 0)
	const reaction = await sendStickerReaction({ send: async () => {} }, PEER, { ...KEY }, '👍')
	assert.ok(reaction.protoBytes.length > 0)
})

test('fix2315: a view-once sender function with an error field refuses view-once-no-sender', async () => {
	let sends = 0
	const sender = withFields(async () => { sends += 1 }, { error: 'sender read failed' })
	await assert.rejects(
		sendViewOnceText(sender, PEER, 'halo'),
		(err) => err.code === 'service/view-once-no-sender'
	)
	assert.equal(sends, 0)
})

test('fix2315: a sticker sender object with acknowledged false refuses sticker-reaction-no-sender', async () => {
	let sends = 0
	const sender = withFields({ send: async () => { sends += 1 } }, { acknowledged: false })
	await assert.rejects(
		sendStickerReaction(sender, PEER, { ...KEY }, '👍'),
		(err) => err.code === 'service/sticker-reaction-no-sender'
	)
	assert.equal(sends, 0)
})

test('fix2315: a sticker send function with an errors field refuses sticker-reaction-no-sender', async () => {
	let sends = 0
	const send = withFields(async () => { sends += 1 }, { errors: ['sender read failed'] })
	await assert.rejects(
		sendStickerReaction({ send }, PEER, { ...KEY }, '👍'),
		(err) => err.code === 'service/sticker-reaction-no-sender'
	)
	assert.equal(sends, 0)
})
