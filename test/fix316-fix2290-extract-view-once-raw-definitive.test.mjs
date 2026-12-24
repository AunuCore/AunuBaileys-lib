// fix2290 (HB-631 addendum 37): lawful raw bytes or a
// lawful base record carrying a definitive refusal field
// still recovered the view-once message and its media key.
// Extraction now yields undefined, the error-only verdict;
// empty refusal fields stay lawful. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { extractViewOnceFromRawMessage } from '../dist/esm/services/view-once-download.js'

const rawBytes = () =>
	buildMessageProto(
		{
			image: {
				url: 'https://mmg.whatsapp.net/raw1',
				mimetype: 'image/jpeg',
				fileSha256: new Uint8Array(32).fill(3),
				mediaKey: new Uint8Array(32).fill(9),
				caption: 'raw caption'
			}
		},
		{ viewOnce: 'v2' }
	)
const base = () => ({ id: 'RAW1', chatId: '628111@s.whatsapp.net', from: '628222@s.whatsapp.net', fromMe: false, timestamp: 1_700_000_000 })
const withRefusal = (bytes, refusal) => Object.assign(new Uint8Array(bytes), refusal)

test('fix2290 control: clean and empty-refusal raw bytes and base recover', () => {
	for (const refusal of [{}, { error: '', errors: [], acknowledged: true }, { error: 0 }]) {
		const recovered = extractViewOnceFromRawMessage(withRefusal(rawBytes(), refusal), Object.assign(base(), refusal))
		assert.equal(recovered?.id, 'RAW1')
		assert.equal(recovered?.viewOnce, 'v2')
		assert.equal(recovered?.content?.image?.mediaKey?.[0], 9)
	}
})

test('fix2290: definitive raw bytes or base recover nothing', () => {
	for (const refusal of [{ error: 'read failed' }, { acknowledged: false }, { errors: [{ message: 'read failed' }] }]) {
		assert.equal(extractViewOnceFromRawMessage(withRefusal(rawBytes(), refusal), base()), undefined)
		assert.equal(extractViewOnceFromRawMessage(rawBytes(), Object.assign(base(), refusal)), undefined)
	}
})

test('fix2290 contrast: error-only input already recovers nothing', () => {
	assert.equal(extractViewOnceFromRawMessage({ error: 'read failed' }, base()), undefined)
	assert.equal(extractViewOnceFromRawMessage(rawBytes(), { error: 'read failed' }), undefined)
})
