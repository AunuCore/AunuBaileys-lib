// fix2140 (HB-676 addendum 259): the sendStickerReaction
// loop read a definitive record ack ({acknowledged:false}
// or a non-empty error) as sent, so the count rose and the
// call resolved full. It now refuses
// service/photo-reaction-send-failed with the partial
// progress; void/plain/empty-error records stay lawful and
// a throwing field getter refuses structured. Fully
// offline.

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

const throwingAck = () => {
	const ack = {}
	Object.defineProperty(ack, 'acknowledged', {
		get() {
			throw new Error('field boom')
		}
	})
	return ack
}

for (const [label, ack] of [
	['acknowledged-false', { acknowledged: false }],
	['error-string', { error: 'not sent' }],
	['error-object', { error: { code: 'x' } }],
	['throwing-acknowledged-getter', throwingAck()]
]) {
	test(`fix2140: a send ack of ${label} refuses with partial progress`, async () => {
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

test('fix2140 control: void, plain and empty-error acks count as sent', async () => {
	for (const ack of [undefined, {}, { id: 'M1' }, { acknowledged: true }, { error: null }, { error: '' }, { error: [] }]) {
		const reactions = new PhotoReactions({
			upload: async () => descriptor(),
			send: async () => ack
		})
		assert.equal(await reactions.sendStickerReaction({ chat: CHAT, id: 'M1' }, WEBP, { count: 2 }), 2)
		reactions.dispose()
	}
})
