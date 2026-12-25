// fix2543 (HB-676 addendum 282): the sticker sender
// answered a lawful ack inside a Promise carrying a
// definitive refusal field, and the send read as landed.
// The answer carrier now takes the sticker-send-failed
// verdict an error-only ack takes, with the built sticker
// riding it; empty refusal spellings stay lawful.
// Fully offline.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { computeMediaEncSha256 } from '../dist/esm/services/media.js'
import { sendSticker } from '../dist/esm/services/sticker.js'

const CHAT = '628111@s.whatsapp.net'
const WEBP = new Uint8Array(
	Buffer.from('524946461c000000574542505650384c0f0000002f09c002000000000000000000000000', 'hex')
)
const KEY = new Uint8Array(32).fill(0x33)
const sha256 = (bytes) => new Uint8Array(createHash('sha256').update(bytes).digest())
const upload = async (bytes) => ({
	url: 'https://mmg.whatsapp.net/m/abc',
	fileSha256: sha256(bytes),
	fileEncSha256: computeMediaEncSha256(KEY, 'sticker', bytes),
	mediaKey: KEY,
	directPath: '/m/abc',
	mediaKeyTimestamp: 1700000000
})
const definitivePromise = (value, extra) => Object.assign(Promise.resolve(value), extra)
const definitiveThenable = (value) => ({
	error: 'port failed',
	then: (onFulfilled) => onFulfilled(value)
})
const SPELLINGS = [
	['error', { error: 'port failed' }],
	['acknowledged-false', { acknowledged: false }],
	['errors-envelope', { errors: ['port failed'] }]
]
const EMPTY_SPELLINGS = [
	{ error: 0, errors: [], acknowledged: true },
	{ error: '', errors: [], acknowledged: true }
]

for (const [label, extra] of SPELLINGS) {
	test(`fix2543: a lawful ack in a definitive ${label} sender Promise refuses sticker-send-failed`, async () => {
		await assert.rejects(sendSticker({ send: () => definitivePromise({ id: 'M1' }, extra) }, CHAT, WEBP, upload), (err) => {
			assert.equal(err.code, 'service/sticker-send-failed')
			assert.ok(err.context?.builtSticker, 'the built sticker rides the verdict for a retry')
			return true
		})
	})
}

test('fix2543: a lawful ack in a definitive thenable refuses sticker-send-failed', async () => {
	await assert.rejects(
		sendSticker({ send: () => definitiveThenable({ id: 'M1' }) }, CHAT, WEBP, upload),
		(err) => err && err.code === 'service/sticker-send-failed'
	)
})

test('fix2543 contrast: an error-only ack keeps the sticker-send-failed verdict', async () => {
	await assert.rejects(
		sendSticker({ send: async () => ({ error: 'not sent' }) }, CHAT, WEBP, upload),
		(err) => err && err.code === 'service/sticker-send-failed'
	)
})

test('fix2543 control: empty refusal spellings on the ack Promise stay lawful', async () => {
	for (const extra of EMPTY_SPELLINGS) {
		const built = await sendSticker({ send: () => definitivePromise({ id: 'M1' }, extra) }, CHAT, WEBP, upload)
		assert.ok(built.protoBytes.length > 0)
	}
})
