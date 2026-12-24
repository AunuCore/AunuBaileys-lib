// fix2407 (HB-909 addendum 11): a lawful view-once
// message record — its content, or the quoted record —
// carrying a definitive refusal field still downloaded
// successfully, although the credential predicate already
// refused it. Each now refuses
// runtime/view-once-invalid-input, the error-only
// verdict, before any download; empty refusal fields
// stay lawful. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { ViewOnceDownloader } from '../dist/esm/services/view-once-download.js'

const hasCode = (code) => (err) => err && err.code === code
const makeMessage = (id = 'm1') => ({
	id,
	chatId: '628111@s.whatsapp.net',
	from: '628111@s.whatsapp.net',
	fromMe: false,
	timestamp: 1700000000,
	viewOnce: 'v2',
	content: {
		image: { mediaKey: new Uint8Array(32).fill(7), url: 'https://mmg.whatsapp.net/x', directPath: '/x' }
	}
})
const makeDownloader = (calls) =>
	new ViewOnceDownloader(async () => {
		calls.count += 1
		return new Uint8Array([9, 9, 9])
	})

test('fix2407 control: clean and empty-refusal records still download', async () => {
	for (const refusal of [{}, { error: '', errors: [], acknowledged: true }, { error: 0 }]) {
		const calls = { count: 0 }
		const downloader = makeDownloader(calls)
		const message = makeMessage()
		Object.assign(message, refusal)
		Object.assign(message.content, refusal)
		const quoted = makeMessage('m2')
		Object.assign(quoted, refusal)
		Object.assign(quoted.content, refusal)
		const result = await downloader.downloadViewOnce(message, quoted)
		assert.equal(result.type, 'image')
		assert.equal(result.data.length, 3)
		assert.equal(calls.count, 1)
		downloader.dispose()
	}
})

test('fix2407: a definitive message, content, or quoted record refuses invalid-input', async () => {
	for (const refusal of [{ error: 'message failed' }, { acknowledged: false }, { errors: [{ message: 'message failed' }] }]) {
		for (const mark of [
			(message, quoted) => Object.assign(message, refusal),
			(message, quoted) => Object.assign(message.content, refusal),
			(message, quoted) => Object.assign(quoted, refusal),
			(message, quoted) => Object.assign(quoted.content, refusal)
		]) {
			const calls = { count: 0 }
			const downloader = makeDownloader(calls)
			const message = makeMessage()
			const quoted = makeMessage('m2')
			mark(message, quoted)
			await assert.rejects(
				() => downloader.downloadViewOnce(message, quoted),
				hasCode('runtime/view-once-invalid-input')
			)
			assert.equal(calls.count, 0)
			downloader.dispose()
		}
	}
})

test('fix2407 contrast: an error-only message keeps the invalid-input verdict', async () => {
	const calls = { count: 0 }
	const downloader = makeDownloader(calls)
	await assert.rejects(
		() => downloader.downloadViewOnce({ error: 'message failed' }),
		hasCode('runtime/view-once-invalid-input')
	)
	assert.equal(calls.count, 0)
	downloader.dispose()
})
