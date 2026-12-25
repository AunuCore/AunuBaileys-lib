// fix2618 (HB-957 addendum 36): the upload port
// answered a lawful descriptor inside a Promise
// carrying a definitive refusal field, and the
// descriptor was sent and cached for the reuse window.
// The answer carrier now takes the invalid-upload
// verdict an error-only descriptor takes; empty
// refusal spellings on the Promise stay lawful.
// Fully offline.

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
const invalidUpload = (err) => err && err.code === 'runtime/photo-reaction-invalid-upload'

const makeReactions = (upload) => {
	let sends = 0
	const reactions = new PhotoReactions({
		upload,
		send: async () => {
			sends += 1
		}
	})
	return { reactions, sends: () => sends }
}

for (const [label, extra] of SPELLINGS) {
	test(`fix2618: a lawful descriptor in a definitive ${label} upload Promise refuses invalid-upload`, async () => {
		const { reactions, sends } = makeReactions(() => definitivePromise(descriptor(), extra))
		try {
			await assert.rejects(reactions.sendStickerReaction({ chat: CHAT, id: 'M1' }, WEBP), invalidUpload)
			assert.equal(sends(), 0, 'nothing sent behind a refused upload')
			assert.equal(reactions.cachedUploads, 0, 'the refused descriptor never enters the cache')
		} finally {
			reactions.dispose()
		}
	})
}

test('fix2618: a lawful descriptor in a definitive upload thenable refuses invalid-upload', async () => {
	const { reactions, sends } = makeReactions(() => definitiveThenable(descriptor()))
	try {
		await assert.rejects(reactions.sendStickerReaction({ chat: CHAT, id: 'M1' }, WEBP), invalidUpload)
		assert.equal(sends(), 0)
		assert.equal(reactions.cachedUploads, 0)
	} finally {
		reactions.dispose()
	}
})

test('fix2618: a definitive upload Promise that later rejects still refuses invalid-upload, unorphaned', async () => {
	const { reactions, sends } = makeReactions(() =>
		Object.assign(Promise.reject(new Error('late failure')), { error: 'upload failed' })
	)
	try {
		await assert.rejects(reactions.sendStickerReaction({ chat: CHAT, id: 'M1' }, WEBP), invalidUpload)
		assert.equal(sends(), 0)
	} finally {
		reactions.dispose()
	}
})

test('fix2618 contrast: an error-only descriptor keeps the invalid-upload verdict', async () => {
	const { reactions, sends } = makeReactions(async () => ({ error: 'upload failed' }))
	try {
		await assert.rejects(reactions.sendStickerReaction({ chat: CHAT, id: 'M1' }, WEBP), invalidUpload)
		assert.equal(sends(), 0)
	} finally {
		reactions.dispose()
	}
})

test('fix2618 control: empty refusal spellings on the upload Promise stay lawful', async () => {
	for (const extra of EMPTY_SPELLINGS) {
		const { reactions, sends } = makeReactions(() => definitivePromise(descriptor(), extra))
		try {
			assert.equal(await reactions.sendStickerReaction({ chat: CHAT, id: 'M1' }, WEBP), 1)
			assert.equal(sends(), 1)
			assert.equal(reactions.cachedUploads, 1)
		} finally {
			reactions.dispose()
		}
	}
})
