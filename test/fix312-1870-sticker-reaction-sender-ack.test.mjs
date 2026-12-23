// fix1870 (HB-676 addendum 174): sendStickerReaction rode
// sendViaPort, which returned the sender ack unjudged, so
// a false/null "not sent" verdict resolved as delivered.
// The ack judgement in sendViaPort (fix1843) closes this
// surface too; this pins the sticker-reaction verdict.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { sendStickerReaction } from '../dist/esm/services/relay-extras.js'

const CHAT = '628111@s.whatsapp.net'
const KEY = { chat: CHAT, id: 'M1' }

for (const ack of [false, null]) {
	test(`fix1870: a sender ack of ${String(ack)} refuses sender-failed`, async () => {
		await assert.rejects(
			sendStickerReaction({ send: async () => ack }, CHAT, KEY, '❤️'),
			(err) => err.code === 'service/sender-failed'
		)
	})
}

test('fix1870 control: a void ack resolves the built reaction', async () => {
	const built = await sendStickerReaction({ send: async () => {} }, CHAT, KEY, '❤️')
	assert.ok(built.protoBytes.length > 0)
})
