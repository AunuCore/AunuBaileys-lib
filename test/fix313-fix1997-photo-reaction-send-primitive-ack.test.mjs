// fix1997 (HB-676 addendum 211): the photo-reaction send
// loop judged only a false/null ack — a primitive/array
// ack counted as sent and resolved the full count. Only a
// void or non-array object ack is lawful now; the refusal
// carries the partial progress. Fully offline.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { PhotoReactions } from '../dist/esm/services/photo-reactions.js'

const CHAT = '628111@s.whatsapp.net'
const WEBP = new Uint8Array(
	Buffer.from('524946461c000000574542505650384c0f0000002f09c002000000000000000000000000', 'hex')
)
const descriptor = () => ({
	url: 'https://mmg.whatsapp.net/v/x',
	mimetype: 'image/webp',
	fileSha256: new Uint8Array(createHash('sha256').update(WEBP).digest()),
	mediaKey: new Uint8Array(32).fill(9),
	directPath: '/v/x',
	width: 10,
	height: 12
})

for (const ack of [0, '', 'ERR', true, Number.NaN, []]) {
	test(`fix1997: a send ack of ${Array.isArray(ack) ? 'array' : `${typeof ack}:${String(ack)}`} refuses with partial progress`, async () => {
		let sends = 0
		const reactions = new PhotoReactions({
			upload: async () => descriptor(),
			send: async () => {
				sends += 1
				return sends === 1 ? undefined : ack
			}
		})
		await assert.rejects(
			reactions.sendStickerReaction({ chat: CHAT, id: 'M1' }, WEBP, { count: 2 }),
			(err) => {
				assert.equal(err.code, 'service/photo-reaction-send-failed')
				assert.equal(err.context?.sent, 1, 'the landed reaction is counted')
				assert.equal(err.context?.attempted, 2)
				return true
			}
		)
		reactions.dispose()
	})
}

test('fix1997 control: void and object acks count as sent', async () => {
	for (const ack of [undefined, { id: 'M1' }]) {
		const reactions = new PhotoReactions({
			upload: async () => descriptor(),
			send: async () => ack
		})
		assert.equal(await reactions.sendStickerReaction({ chat: CHAT, id: 'M1' }, WEBP, { count: 2 }), 2)
		reactions.dispose()
	}
})
