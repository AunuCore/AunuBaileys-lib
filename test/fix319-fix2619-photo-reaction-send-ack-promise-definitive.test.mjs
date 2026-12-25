// fix2619 (HB-676 addendum 292): the send port
// answered a lawful ack inside a Promise carrying a
// definitive refusal field, and the reaction read as
// sent. The answer carrier now takes the send-failed
// verdict an error-only ack takes, partial progress
// and all; empty refusal spellings on the Promise
// stay lawful. Fully offline.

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
const sendFailed = (err) => {
	assert.equal(err.code, 'service/photo-reaction-send-failed')
	assert.equal(err.context?.sent, 0, 'no reaction counted behind a refused ack')
	assert.equal(err.context?.attempted, 1)
	return true
}

const makeReactions = (send) => {
	let sends = 0
	const reactions = new PhotoReactions({
		upload: async () => descriptor(),
		send: (...args) => {
			sends += 1
			return send(...args)
		}
	})
	return { reactions, sends: () => sends }
}

for (const [label, extra] of SPELLINGS) {
	test(`fix2619: a lawful ack in a definitive ${label} send Promise refuses send-failed`, async () => {
		const { reactions, sends } = makeReactions(() => definitivePromise({ id: 'M1' }, extra))
		try {
			await assert.rejects(reactions.sendStickerReaction({ chat: CHAT, id: 'M1' }, WEBP), sendFailed)
			assert.equal(sends(), 1)
		} finally {
			reactions.dispose()
		}
	})
}

test('fix2619: a lawful ack in a definitive send thenable refuses send-failed', async () => {
	const { reactions, sends } = makeReactions(() => definitiveThenable({ id: 'M1' }))
	try {
		await assert.rejects(reactions.sendStickerReaction({ chat: CHAT, id: 'M1' }, WEBP), sendFailed)
		assert.equal(sends(), 1)
	} finally {
		reactions.dispose()
	}
})

test('fix2619: a definitive send Promise that later rejects still refuses send-failed, unorphaned', async () => {
	const { reactions } = makeReactions(() =>
		Object.assign(Promise.reject(new Error('late failure')), { error: 'not sent' })
	)
	try {
		await assert.rejects(reactions.sendStickerReaction({ chat: CHAT, id: 'M1' }, WEBP), sendFailed)
	} finally {
		reactions.dispose()
	}
})

test('fix2619 contrast: an error-only ack keeps the send-failed verdict', async () => {
	const { reactions } = makeReactions(async () => ({ error: 'not sent' }))
	try {
		await assert.rejects(reactions.sendStickerReaction({ chat: CHAT, id: 'M1' }, WEBP), sendFailed)
	} finally {
		reactions.dispose()
	}
})

test('fix2619 control: empty refusal spellings on the send Promise stay lawful', async () => {
	for (const extra of EMPTY_SPELLINGS) {
		const { reactions, sends } = makeReactions(() => definitivePromise({ id: 'M1' }, extra))
		try {
			assert.equal(await reactions.sendStickerReaction({ chat: CHAT, id: 'M1' }, WEBP), 1)
			assert.equal(sends(), 1)
		} finally {
			reactions.dispose()
		}
	}
})
