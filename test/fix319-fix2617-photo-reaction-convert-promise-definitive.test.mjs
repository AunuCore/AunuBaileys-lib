// fix2617 (HB-957 addendum 35): the converter port
// answered lawful WebP bytes inside a Promise carrying
// a definitive refusal field, and the bytes were
// uploaded, sent and cached. The answer carrier now
// takes the conversion-failed verdict an error-only
// answer takes; empty refusal spellings on the Promise
// stay lawful. Fully offline.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { PhotoReactions } from '../dist/esm/services/photo-reactions.js'

const CHAT = '628111@s.whatsapp.net'
const WEBP = new Uint8Array(
	Buffer.from('524946461c000000574542505650384c0f0000002f09c002000000000000000000000000', 'hex')
)
const PHOTO = new Uint8Array([1, 2, 3, 4])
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
const conversionFailed = (err) => err && err.code === 'runtime/photo-reaction-conversion-failed'

const makeReactions = (convertToSticker) => {
	let uploads = 0
	let sends = 0
	const reactions = new PhotoReactions({
		upload: async () => {
			uploads += 1
			return descriptor()
		},
		send: async () => {
			sends += 1
		},
		convertToSticker
	})
	return { reactions, uploads: () => uploads, sends: () => sends }
}

for (const [label, extra] of SPELLINGS) {
	test(`fix2617: lawful WebP in a definitive ${label} convert Promise refuses conversion-failed`, async () => {
		const { reactions, uploads, sends } = makeReactions(() => definitivePromise(WEBP, extra))
		try {
			await assert.rejects(reactions.sendStickerReaction({ chat: CHAT, id: 'M1' }, PHOTO), conversionFailed)
			assert.equal(uploads(), 0, 'nothing uploaded behind a refused conversion')
			assert.equal(sends(), 0)
			assert.equal(reactions.cachedUploads, 0)
		} finally {
			reactions.dispose()
		}
	})
}

test('fix2617: lawful WebP in a definitive convert thenable refuses conversion-failed', async () => {
	const { reactions, uploads, sends } = makeReactions(() => definitiveThenable(WEBP))
	try {
		await assert.rejects(reactions.sendStickerReaction({ chat: CHAT, id: 'M1' }, PHOTO), conversionFailed)
		assert.equal(uploads(), 0)
		assert.equal(sends(), 0)
	} finally {
		reactions.dispose()
	}
})

test('fix2617: a definitive convert Promise that later rejects still refuses conversion-failed, unorphaned', async () => {
	const { reactions, sends } = makeReactions(() =>
		Object.assign(Promise.reject(new Error('late failure')), { error: 'convert failed' })
	)
	try {
		await assert.rejects(reactions.sendStickerReaction({ chat: CHAT, id: 'M1' }, PHOTO), conversionFailed)
		assert.equal(sends(), 0)
	} finally {
		reactions.dispose()
	}
})

test('fix2617 contrast: an error-only convert answer keeps the conversion-failed verdict', async () => {
	const { reactions, sends } = makeReactions(async () => ({ error: 'convert failed' }))
	try {
		await assert.rejects(reactions.sendStickerReaction({ chat: CHAT, id: 'M1' }, PHOTO), conversionFailed)
		assert.equal(sends(), 0)
	} finally {
		reactions.dispose()
	}
})

test('fix2617 control: empty refusal spellings on the convert Promise stay lawful', async () => {
	for (const extra of EMPTY_SPELLINGS) {
		const { reactions, sends } = makeReactions(() => definitivePromise(WEBP, extra))
		try {
			assert.equal(await reactions.sendStickerReaction({ chat: CHAT, id: 'M1' }, PHOTO), 1)
			assert.equal(sends(), 1)
			assert.equal(reactions.cachedUploads, 1)
		} finally {
			reactions.dispose()
		}
	}
})
