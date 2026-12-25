// fix2542 (HB-957 addendum 29): the sticker upload port
// answered a lawful descriptor inside a Promise carrying
// a definitive refusal field, and the descriptor was
// published to the proto over a blob the port stated had
// failed to upload. The answer carrier now takes the
// service/invalid-request verdict an error-only descriptor
// takes; empty refusal spellings on the Promise stay
// lawful. Fully offline.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { computeMediaEncSha256 } from '../dist/esm/services/media.js'
import { buildSticker } from '../dist/esm/services/sticker.js'

const WEBP = new Uint8Array(
	Buffer.from('524946461c000000574542505650384c0f0000002f09c002000000000000000000000000', 'hex')
)
const KEY = new Uint8Array(32).fill(7)
const sha256 = (bytes) => new Uint8Array(createHash('sha256').update(bytes).digest())
const hasCode = (code) => (err) => err && err.code === code
const descriptor = (bytes, mediaType) => ({
	url: 'https://mmg.whatsapp.net/m/sticker-x',
	fileSha256: sha256(bytes),
	fileEncSha256: computeMediaEncSha256(KEY, mediaType, bytes),
	mediaKey: KEY,
	directPath: '/m/sticker-x',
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
	test(`fix2542: a lawful descriptor in a definitive ${label} upload Promise refuses invalid-request`, async () => {
		await assert.rejects(
			() => buildSticker((bytes, mediaType) => definitivePromise(descriptor(bytes, mediaType), extra), WEBP),
			hasCode('service/invalid-request')
		)
	})
}

test('fix2542: a lawful descriptor in a definitive thenable refuses invalid-request', async () => {
	await assert.rejects(
		() => buildSticker((bytes, mediaType) => definitiveThenable(descriptor(bytes, mediaType)), WEBP),
		hasCode('service/invalid-request')
	)
})

test('fix2542: a definitive upload Promise that later rejects still refuses invalid-request, unorphaned', async () => {
	await assert.rejects(
		() => buildSticker(() => Object.assign(Promise.reject(new Error('late failure')), { error: 'upload failed' }), WEBP),
		hasCode('service/invalid-request')
	)
})

test('fix2542 contrast: an error-only descriptor keeps the invalid-request verdict', async () => {
	await assert.rejects(() => buildSticker(async () => ({ error: 'upload failed' }), WEBP), hasCode('service/invalid-request'))
})

test('fix2542 control: empty refusal spellings on the upload Promise stay lawful', async () => {
	for (const extra of EMPTY_SPELLINGS) {
		const built = await buildSticker((bytes, mediaType) => definitivePromise(descriptor(bytes, mediaType), extra), WEBP)
		assert.ok(built.protoBytes.length > 0)
		assert.equal(built.sticker.directPath, '/m/sticker-x')
	}
})
