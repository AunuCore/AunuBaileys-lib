// fix2620 (HB-676 addendum 293): the sleep port
// answered a lawful void wait inside a Promise
// carrying a definitive refusal field, and the pacing
// gap read as waited. The answer carrier now takes
// the sleep-failed verdict a non-void error-only ack
// takes, partial progress and all; empty refusal
// spellings on the Promise stay lawful. Fully
// offline.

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
const sleepFailed = (err) => {
	assert.equal(err.code, 'service/photo-reaction-sleep-failed')
	assert.equal(err.context?.sent, 1, 'the landed reaction rides the verdict')
	return true
}

const makeReactions = (sleep) => {
	let sends = 0
	const reactions = new PhotoReactions({
		upload: async () => descriptor(),
		send: async () => {
			sends += 1
		},
		sleep
	})
	return { reactions, sends: () => sends }
}

for (const [label, extra] of SPELLINGS) {
	test(`fix2620: a void wait in a definitive ${label} sleep Promise refuses sleep-failed`, async () => {
		const { reactions, sends } = makeReactions(() => definitivePromise(undefined, extra))
		try {
			await assert.rejects(
				reactions.sendStickerReaction({ chat: CHAT, id: 'M1' }, WEBP, { count: 2, delayMs: 300 }),
				sleepFailed
			)
			assert.equal(sends(), 1, 'the second reaction never left behind an unwaited gap')
		} finally {
			reactions.dispose()
		}
	})
}

test('fix2620: a void wait in a definitive sleep thenable refuses sleep-failed', async () => {
	const { reactions, sends } = makeReactions(() => definitiveThenable(undefined))
	try {
		await assert.rejects(
			reactions.sendStickerReaction({ chat: CHAT, id: 'M1' }, WEBP, { count: 2, delayMs: 300 }),
			sleepFailed
		)
		assert.equal(sends(), 1)
	} finally {
		reactions.dispose()
	}
})

test('fix2620: a definitive sleep Promise that later rejects still refuses sleep-failed, unorphaned', async () => {
	const { reactions, sends } = makeReactions(() =>
		Object.assign(Promise.reject(new Error('late failure')), { error: 'no wait' })
	)
	try {
		await assert.rejects(
			reactions.sendStickerReaction({ chat: CHAT, id: 'M1' }, WEBP, { count: 2, delayMs: 300 }),
			sleepFailed
		)
		assert.equal(sends(), 1)
	} finally {
		reactions.dispose()
	}
})

test('fix2620 contrast: an error-only sleep ack keeps the sleep-failed verdict', async () => {
	const { reactions, sends } = makeReactions(async () => ({ error: 'no wait' }))
	try {
		await assert.rejects(
			reactions.sendStickerReaction({ chat: CHAT, id: 'M1' }, WEBP, { count: 2, delayMs: 300 }),
			sleepFailed
		)
		assert.equal(sends(), 1)
	} finally {
		reactions.dispose()
	}
})

test('fix2620 control: empty refusal spellings on the sleep Promise stay lawful', async () => {
	for (const extra of EMPTY_SPELLINGS) {
		const { reactions, sends } = makeReactions(() => definitivePromise(undefined, extra))
		try {
			assert.equal(
				await reactions.sendStickerReaction({ chat: CHAT, id: 'M1' }, WEBP, { count: 2, delayMs: 300 }),
				2
			)
			assert.equal(sends(), 2)
		} finally {
			reactions.dispose()
		}
	}
})
