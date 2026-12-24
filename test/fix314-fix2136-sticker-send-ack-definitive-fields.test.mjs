// fix2136 (HB-676 addendum 255): sendSticker read a
// definitive record ack ({acknowledged:false} or a
// non-empty error) as landed, resolving over the uploaded
// blob with no signal. It now refuses sticker-send-failed
// with the built sticker riding the verdict;
// void/plain/empty-error records stay lawful and a throwing
// field getter refuses structured. Fully offline.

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
	test(`fix2136: a sender ack of ${label} refuses sticker-send-failed with the built sticker`, async () => {
		await assert.rejects(sendSticker({ send: async () => ack }, CHAT, WEBP, upload), (err) => {
			assert.equal(err.code, 'service/sticker-send-failed')
			assert.ok(err.context?.builtSticker, 'the built sticker rides the verdict for a retry')
			return true
		})
	})
}

test('fix2136 control: void, plain and empty-error acks resolve as before', async () => {
	for (const ack of [undefined, {}, { id: 'M1' }, { acknowledged: true }, { error: null }, { error: '' }, { error: [] }]) {
		const built = await sendSticker({ send: async () => ack }, CHAT, WEBP, upload)
		assert.ok(built.protoBytes.length > 0)
	}
})
