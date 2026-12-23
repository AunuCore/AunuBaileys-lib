// fix1868 (HB-775 addendum 23): PhotoReactions snapshotted
// upload/send/convertToSticker/sleep/now bare, so method
// ports keeping state on `this` wrote onto the snapshot
// object instead of the host's options. All five bind to
// the options object at construction; the bound clock is
// the one the upload cache receives. Fully offline.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { PhotoReactions } from '../dist/esm/services/photo-reactions.js'

const CHAT = '628111@s.whatsapp.net'
const WEBP = new Uint8Array(
	Buffer.from('524946461c000000574542505650384c0f0000002f09c002000000000000000000000000', 'hex')
)

test('fix1868: method ports run against the options object', async () => {
	const options = {
		async upload() {
			this.uploads = (this.uploads ?? 0) + 1
			return {
				url: 'https://mmg.whatsapp.net/v/x',
				mimetype: 'image/webp',
				fileSha256: new Uint8Array(createHash('sha256').update(WEBP).digest()),
				mediaKey: new Uint8Array(32).fill(9),
				directPath: '/v/x',
				width: 10,
				height: 12
			}
		},
		async send() {
			this.sends = (this.sends ?? 0) + 1
		},
		async sleep() {
			this.sleeps = (this.sleeps ?? 0) + 1
		},
		now() {
			this.nows = (this.nows ?? 0) + 1
			return 1700000000000
		}
	}
	const reactions = new PhotoReactions(options)
	const sent = await reactions.sendStickerReaction({ chat: CHAT, id: 'M1' }, WEBP, { count: 2, delayMs: 1 })
	assert.equal(sent, 2)
	assert.equal(options.uploads, 1, 'upload state lands on options')
	assert.equal(options.sends, 2, 'send state lands on options')
	assert.equal(options.sleeps, 1, 'sleep state lands on options')
	assert.ok(options.nows >= 1, 'the cache clock is the bound options clock')
	reactions.dispose()
})

test('fix1868: a method converter runs against the options object', async () => {
	const options = {
		convertToSticker() {
			this.converts = (this.converts ?? 0) + 1
			return WEBP
		},
		async upload() {
			return {
				url: 'https://mmg.whatsapp.net/v/x',
				mimetype: 'image/webp',
				fileSha256: new Uint8Array(createHash('sha256').update(WEBP).digest()),
				mediaKey: new Uint8Array(32).fill(9),
				directPath: '/v/x',
				width: 10,
				height: 12
			}
		},
		async send() {}
	}
	const reactions = new PhotoReactions(options)
	const sent = await reactions.sendStickerReaction({ chat: CHAT, id: 'M1' }, new Uint8Array([1, 2, 3]))
	assert.equal(sent, 1)
	assert.equal(options.converts, 1, 'converter state lands on options')
	reactions.dispose()
})
