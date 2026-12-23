// fix1995 (HB-676 addendum 209): sendSticker judged only
// a false/null sender ack — a primitive/array ack resolved
// as landed after the upload, orphaning the blob with no
// signal. Only a void or non-array object ack is lawful
// now; the refusal carries the built sticker. Offline.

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

for (const ack of [0, '', 'ERR', true, Number.NaN, []]) {
	test(`fix1995: a sender ack of ${Array.isArray(ack) ? 'array' : `${typeof ack}:${String(ack)}`} refuses sticker-send-failed with the built sticker`, async () => {
		const sender = { send: async () => ack }
		await assert.rejects(sendSticker(sender, CHAT, WEBP, upload), (err) => {
			assert.equal(err.code, 'service/sticker-send-failed')
			assert.ok(err.context?.builtSticker, 'the built sticker rides the verdict for a retry')
			return true
		})
	})
}

test('fix1995 control: void and object acks resolve as before', async () => {
	const voidBuilt = await sendSticker({ send: async () => {} }, CHAT, WEBP, upload)
	assert.ok(voidBuilt.protoBytes.length > 0)
	const objectBuilt = await sendSticker({ send: async () => ({ id: 'M1' }) }, CHAT, WEBP, upload)
	assert.ok(objectBuilt.protoBytes.length > 0)
})
