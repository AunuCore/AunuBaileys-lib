// fix321-viewonce-raw-base-sanitize.test.mjs — batch 3.0.21
// item 19 (HB-1018 addendum 89): the raw-recovery base sanitised
// id/chatId but let `from` (ESC-bearing, unbounded) and a negative
// or fractional timestamp ride into the recovered message verbatim;
// a `from` past the copy budget then made downloadViewOnceFromRaw
// refuse valid view-once bytes with the store's code. `from` is
// now sanitised like an identity and the timestamp must be a
// non-negative safe integer.

import assert from 'node:assert/strict'
import test from 'node:test'

import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { ViewOnceDownloader, extractViewOnceFromRawMessage } from '../dist/esm/services/view-once-download.js'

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
	timestamp: 1_700_000_000,
	...overrides
})

test('item 19: a control-bearing or overlong base.from is sanitised to empty', () => {
	assert.equal(extractViewOnceFromRawMessage(rawBytes(), base({ from: '628222\u001b[31m@s.whatsapp.net' })).from, '')
	assert.equal(extractViewOnceFromRawMessage(rawBytes(), base({ from: 'x'.repeat(100_000) })).from, '')
	assert.equal(extractViewOnceFromRawMessage(rawBytes(), base({ from: 42 })).from, '')
})

test('item 19: an out-of-range base.timestamp falls back to 0', () => {
	assert.equal(extractViewOnceFromRawMessage(rawBytes(), base({ timestamp: -5 })).timestamp, 0)
	assert.equal(extractViewOnceFromRawMessage(rawBytes(), base({ timestamp: 1.5 })).timestamp, 0)
	assert.equal(extractViewOnceFromRawMessage(rawBytes(), base({ timestamp: Number.MAX_SAFE_INTEGER + 1 })).timestamp, 0)
})

test('item 19 controls: a clean base rides verbatim', () => {
	const recovered = extractViewOnceFromRawMessage(rawBytes(), base())
	assert.equal(recovered.from, '628222@s.whatsapp.net')
	assert.equal(recovered.timestamp, 1_700_000_000)
})

test('item 19: a base.from past the copy budget no longer refuses valid bytes', async () => {
	const downloader = new ViewOnceDownloader(async () => new Uint8Array([8]))
	const result = await downloader.downloadViewOnceFromRaw(rawBytes(), base({ from: 'x'.repeat(17_000_000) }))
	assert.deepEqual([...result.data], [8])
	assert.equal(result.caption, 'dari byte mentah')
})
