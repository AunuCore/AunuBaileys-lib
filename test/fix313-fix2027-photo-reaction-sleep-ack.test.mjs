// fix2027 (HB-676 addendum 228): the photo-reaction pacing
// sleep ack was not judged — a sleep answering a non-void
// value without waiting read as slept, so the next reaction
// left at once with no pacing. Only a void sleep ack is a
// slept wait now; anything else takes the sleep-failure
// path with the partial progress. Fully offline.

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
const label = (ack) => (Array.isArray(ack) ? 'array' : `${typeof ack}:${String(ack)}`)

for (const ack of [0, '', 'ERR', true, Number.NaN, [], false, null, {}]) {
	test(`fix2027: a sleep ack of ${label(ack)} refuses photo-reaction-sleep-failed`, async () => {
		let sends = 0
		const reactions = new PhotoReactions({
			upload: async () => descriptor(),
			send: async () => {
				sends += 1
			},
			sleep: async () => ack
		})
		try {
			await assert.rejects(
				reactions.sendStickerReaction({ chat: CHAT, id: 'M1' }, WEBP, { count: 2, delayMs: 300 }),
				(err) => {
					assert.equal(err.code, 'service/photo-reaction-sleep-failed')
					assert.equal(err.context?.sent, 1, 'the landed reaction rides the verdict')
					return true
				}
			)
			assert.equal(sends, 1, 'the second reaction never left behind an unwaited gap')
		} finally {
			reactions.dispose()
		}
	})
}

test('fix2027 control: a void sleep ack still paces and sends both', async () => {
	let sleeps = 0
	const reactions = new PhotoReactions({
		upload: async () => descriptor(),
		send: async () => {},
		sleep: async () => {
			sleeps += 1
		}
	})
	try {
		assert.equal(await reactions.sendStickerReaction({ chat: CHAT, id: 'M1' }, WEBP, { count: 2, delayMs: 300 }), 2)
		assert.equal(sleeps, 1)
	} finally {
		reactions.dispose()
	}
})
