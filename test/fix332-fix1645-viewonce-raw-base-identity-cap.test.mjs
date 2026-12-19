// fix332-fix1645-viewonce-raw-base-identity-cap —
// HB-1018 addendum 125 (batch 3.0.32 item 77):
// extractViewOnceFromRawMessage accepted a base id or
// chatId past the recent store's length caps, so the
// recovered message could never be remembered — the
// direct download still resolved from the proto
// credentials, but the stripped second copy the store
// exists to heal failed view-once-key-missing. The
// extract now refuses an over-cap base identity with
// the same undefined verdict as every other unusable
// base.

import assert from 'node:assert/strict'
import test from 'node:test'

import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { extractViewOnceFromRawMessage, ViewOnceDownloader } from '../dist/esm/services/view-once-download.js'

const rawBytes = () =>
	buildMessageProto(
		{
			image: {
				url: 'https://mmg.whatsapp.net/raw1',
				mimetype: 'image/jpeg',
				fileSha256: new Uint8Array(32).fill(3),
				mediaKey: new Uint8Array(32).fill(9),
				caption: 'dari byte mentah'
			}
		},
		{ viewOnce: 'v2' }
	)

const base = (overrides = {}) => ({
	id: 'RAW1',
	chatId: '628111@s.whatsapp.net',
	from: '628222@s.whatsapp.net',
	fromMe: false,
	timestamp: 1700000000,
	...overrides
})

test('control: a clean base recovers and the stripped copy heals from the store', async () => {
	const recovered = extractViewOnceFromRawMessage(rawBytes(), base())
	assert.notEqual(recovered, undefined)
	assert.equal(recovered.id, 'RAW1')

	const downloader = new ViewOnceDownloader(async () => new Uint8Array([8, 9]))
	const result = await downloader.downloadViewOnceFromRaw(rawBytes(), base())
	assert.deepEqual([...result.data], [8, 9])
	assert.equal(downloader.recentMessages.size, 1)

	const stripped = {
		id: 'RAW1',
		chatId: '628111@s.whatsapp.net',
		from: '628222@s.whatsapp.net',
		fromMe: false,
		timestamp: 1700000000,
		content: { image: { url: 'https://mmg.whatsapp.net/raw1', mimetype: 'image/jpeg', viewOnce: true } }
	}
	const healed = await downloader.downloadViewOnce(stripped)
	assert.deepEqual([...healed.data], [8, 9])
})

test('a base id past the store cap recovers nothing', () => {
	const recovered = extractViewOnceFromRawMessage(rawBytes(), base({ id: 'x'.repeat(5000) }))
	assert.equal(recovered, undefined)
})

test('a base chatId past the store cap recovers nothing', () => {
	const recovered = extractViewOnceFromRawMessage(rawBytes(), base({ chatId: `${'6'.repeat(300)}@s.whatsapp.net` }))
	assert.equal(recovered, undefined)
})

test('control: identities exactly at the caps still recover', () => {
	const atId = extractViewOnceFromRawMessage(rawBytes(), base({ id: 'x'.repeat(1024) }))
	assert.notEqual(atId, undefined)
	const atChat = extractViewOnceFromRawMessage(rawBytes(), base({ chatId: `${'6'.repeat(241)}@s.whatsapp.net` }))
	assert.notEqual(atChat, undefined)
	assert.equal(atChat.chatId.length, 256)
})
